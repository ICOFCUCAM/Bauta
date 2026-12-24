import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import type { Server } from '../../src/server.js';
import { freshServer } from '../integration/helpers.js';

/**
 * The starters in examples/ (M5.3), built and used as a person would. The Next.js starter is
 * built with `next build`, started, and driven in a browser by two users: each sees only their own
 * todos. The Python and Flutter starters have their own tests, run by the client CI jobs
 * (examples/python-todos/tests, examples/flutter-todos/packages/todos_core/test).
 */
const run = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '../..');
const online = (() => {
  try {
    execFileSync('npm', ['ping'], { stdio: 'ignore', timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
})();
const PASSWORD = 'correct horse battery staple';
// SMOKE_FRAMEWORKS (the CI matrix) runs this file only for its "examples" entry.
const ONLY = process.env.SMOKE_FRAMEWORKS?.split(',').filter(Boolean);
const skip = !online
  ? 'the npm registry is not reachable'
  : ONLY && !ONLY.includes('examples')
    ? 'not selected'
    : false;

let s: Server;
let apiUrl: string;
let anonKey: string;
let work: string;
let browser: Browser | undefined;
const children: ChildProcess[] = [];

async function sh(cmd: string, cwd: string, timeout = 900_000) {
  try {
    await run('bash', ['-c', cmd], {
      cwd,
      env: { ...process.env, npm_config_audit: 'false', npm_config_fund: 'false', CI: '1' },
      timeout,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (e) {
    const x = e as { stdout?: string; stderr?: string; message: string };
    throw new Error(`${cmd}\n${x.message}\n${(x.stdout ?? '').slice(-4000)}\n${(x.stderr ?? '').slice(-4000)}`);
  }
}

before(async () => {
  s = await freshServer('bauta_test_examples');
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  apiUrl = `http://127.0.0.1:${(s.app.server.address() as AddressInfo).port}`;
  anonKey = await s.ctx.jwt.anonKey;
  // The starters' own migrations, as `bauta migration up` applies them.
  const dir = path.join(ROOT, 'examples/bauta/migrations');
  for (const f of readdirSync(dir).sort()) await s.ctx.db.query(readFileSync(path.join(dir, f), 'utf8'));
  await s.ctx.schema.load();
  work = mkdtempSync(path.join(tmpdir(), 'bauta-examples-'));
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

const freePort = () =>
  new Promise<number>((resolve) => {
    const srv = createHttp().listen(0, '127.0.0.1', () => {
      const p = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(p));
    });
  });

async function signUp(page: Page, base: string, who: string) {
  await page.goto(base);
  await page.getByLabel('Email').fill(`${who}-${Date.now()}@example.com`);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign up' }).click();
  await page.getByText(/^Signed in as /).waitFor({ timeout: 30_000 });
}

test(
  'Next.js starter: sign up, add, finish and delete todos; another user sees none of them',
  {
    skip,
  },
  async () => {
    // The example as it is in the repository, with the client packed from this checkout.
    const client = path.join(work, 'client');
    await sh(`mkdir -p "${client}" && npm pack --silent --pack-destination "${client}" ./packages/client`, ROOT);
    const tgz = readdirSync(client).find((f) => /^bauta-client-.*\.tgz$/.test(f))!;
    const dir = path.join(work, 'nextjs-todos');
    cpSync(path.join(ROOT, 'examples/nextjs-todos'), dir, {
      recursive: true,
      filter: (f) => !/node_modules|\.next/.test(f),
    });
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    pkg.dependencies['@bauta/client'] = `file:${path.join(client, tgz)}`;
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
    writeFileSync(
      path.join(dir, '.env.local'),
      `NEXT_PUBLIC_BAUTA_URL=${apiUrl}\nNEXT_PUBLIC_BAUTA_ANON_KEY=${anonKey}\n`,
    );
    await sh('npm install --no-package-lock && npx next build', dir);

    const port = await freePort();
    let log = '';
    const child = spawn('bash', ['-c', `npx next start -p ${port} -H 127.0.0.1`], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    child.stdout!.on('data', (d) => (log += d));
    child.stderr!.on('data', (d) => (log += d));
    children.push(child);
    const base = `http://127.0.0.1:${port}/`;
    for (let i = 0; ; i++) {
      if ((await fetch(base).catch(() => null))?.ok) break;
      if (i > 240) throw new Error(`next start did not answer\n${log.slice(-3000)}`);
      await new Promise((r) => setTimeout(r, 500));
    }

    browser ??= await chromium.launch();
    const problems: string[] = [];
    const watch = (page: Page) => {
      page.on('pageerror', (e) => problems.push(e.message));
      page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
      return page;
    };
    const ada = watch(await (await browser.newContext()).newPage());
    await signUp(ada, base, 'ada');
    // The session cookies are out of reach of page scripts.
    const session = (await ada.context().cookies()).filter((c) => c.value.length > 20);
    assert.ok(session.length > 0, 'a session cookie is set');
    for (const c of session) assert.equal(c.httpOnly, true, c.name);
    assert.equal(await ada.evaluate(() => document.cookie), '');
    await ada.getByLabel('New todo').fill('Write the report');
    await ada.getByRole('button', { name: 'Add' }).click();
    await ada.getByText('Write the report').waitFor();
    await ada.getByRole('button', { name: 'Finish Write the report' }).click();
    await ada.getByRole('button', { name: 'Reopen Write the report' }).waitFor();
    // The session is in cookies: a reload, rendered on the server, still knows the user.
    await ada.reload();
    await ada.getByRole('button', { name: 'Reopen Write the report' }).waitFor();

    const bo = watch(await (await browser.newContext()).newPage());
    await signUp(bo, base, 'bo');
    assert.equal(await bo.locator('li').count(), 0);

    await ada.getByRole('button', { name: 'Delete Write the report' }).click();
    await ada.locator('li').first().waitFor({ state: 'detached' });
    await ada.getByRole('button', { name: 'Sign out' }).click();
    await ada.getByRole('button', { name: 'Sign in' }).waitFor();
    assert.deepEqual(problems, []);
  },
);
