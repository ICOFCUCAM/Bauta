import { test } from 'node:test';
import assert from 'node:assert/strict';

// Studio's Connect centre (M4.C4): how targets are sorted into tabs, how install lines change per
// package manager, and which file a target's code goes in. Plain JavaScript; its shape, for here.
type Target = { label: string; group: string; install: string; code: string; lang: string; note?: string };
type ConnectApi = {
  TARGETS: Record<string, Target>;
  JS_INSTALL: string;
  kindOf(id: string): 'framework' | 'server' | 'direct' | 'orm' | 'mcp';
  forPackageManager(cmd: string, pm: string): string;
  codeFile(t: { code: string; lang: string }): string;
};
const spec = '../../studio/app/pages/connect.js';
const { TARGETS, JS_INSTALL, kindOf, forPackageManager, codeFile } = (await import(spec)) as ConnectApi;

test('every target is in exactly one of the four setup tabs', () => {
  const kinds = new Set(Object.keys(TARGETS).map(kindOf));
  for (const k of kinds) assert.ok(['framework', 'server', 'direct', 'orm'].includes(k), k);
  assert.equal(kindOf('nextjs'), 'framework');
  assert.equal(kindOf('expo'), 'framework');
  assert.equal(kindOf('node'), 'server');
  assert.equal(kindOf('python'), 'server');
  assert.equal(kindOf('jdbc'), 'direct');
  assert.equal(kindOf('psql'), 'direct');
  assert.equal(kindOf('prisma'), 'orm');
  // Each tab's default target exists.
  for (const id of ['nextjs', 'node', 'psql', 'prisma']) assert.ok(TARGETS[id], id);
});

test('install lines for pnpm, yarn and bun; the build-from-clone steps stay npm', () => {
  assert.equal(forPackageManager('npm install pg', 'npm'), 'npm install pg');
  assert.equal(forPackageManager('npm install pg', 'pnpm'), 'pnpm add pg');
  assert.equal(forPackageManager('npm install pg', 'yarn'), 'yarn add pg');
  assert.equal(forPackageManager('npm install pg', 'bun'), 'bun add pg');
  assert.equal(forPackageManager('npx prisma db pull', 'bun'), 'bunx prisma db pull');
  assert.equal(forPackageManager('npx prisma db pull', 'pnpm'), 'pnpm dlx prisma db pull');
  const js = forPackageManager(JS_INSTALL, 'pnpm');
  assert.match(js, /npm install --prefix Bauta\/packages\/client/);
  assert.match(js, /npm pack \.\/Bauta\/packages\/client/);
  assert.match(js, /pnpm add \.\/bauta-client-\*\.tgz$/);
});

test('the BautaBase setups install BautaBase’s own client; only Refine says it uses a third-party provider', () => {
  for (const [id, t] of Object.entries(TARGETS)) {
    if (/supabase/i.test(t.install)) {
      assert.equal(id, 'refine', `${id} installs a Supabase package`);
      assert.match(t.note ?? '', /third-party package, not a BautaBase SDK/);
    }
  }
  for (const id of ['nextjs', 'react', 'node', 'vue', 'svelte']) assert.equal(TARGETS[id].install, JS_INSTALL, id);
});

test('the code file is the path the code names first, else one for its language', () => {
  assert.equal(codeFile({ code: '// src/App.tsx\nexport default 1', lang: 'tsx' }), 'src/App.tsx');
  assert.equal(codeFile({ code: '# app.py\nimport os', lang: 'python' }), 'app.py');
  assert.equal(codeFile({ code: 'import os', lang: 'python' }), 'main.py');
  assert.equal(codeFile({ code: 'const x = 1', lang: 'ts' }), 'index.ts');
  for (const t of Object.values(TARGETS)) assert.match(codeFile(t), /\.[a-z]{1,6}$/, t.label);
});
