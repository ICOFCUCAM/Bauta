import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Studio's navigation definition is plain JavaScript (no build step); its shape, for this test.
type NavItem = { label: string; href: string; perm?: string; nav?: string };
type NavSection = { label: string; items: NavItem[] };
type NavModule = {
  id: string;
  label: string;
  icon: string;
  perm: string;
  href: string;
  match?: string[];
  sections?: NavSection[];
};
type NavApi = {
  AREAS: { id: string; label: string; modules: NavModule[] }[];
  MODULES: NavModule[];
  moduleFor(hash: string): NavModule | null;
  itemFor(mod: NavModule, hash: string): NavItem | null;
  visible(mod: NavModule, can: (p: string) => boolean): { href: string; sections: NavSection[] } | null;
};
const spec = '../../studio/app/nav.js';
const { AREAS, MODULES, moduleFor, itemFor, visible } = (await import(spec)) as NavApi;

const main = readFileSync(new URL('../../studio/app/main.js', import.meta.url), 'utf8');
const dom = readFileSync(new URL('../../studio/app/dom.js', import.meta.url), 'utf8');
// The router's routes, read from main.js (it needs a browser to import).
const routes = [...main.matchAll(/\{\s*pattern: \/(.+?)\/,\s*nav: '([a-z-]+)'/g)].map((m) => ({
  re: new RegExp(m[1].replace(/\\\//g, '/')),
  nav: m[2],
}));
const path = (href: string) => href.replace(/^#\/?/, '').split('?')[0];
const items = MODULES.flatMap((m) => (m.sections ?? []).flatMap((s) => s.items.map((i) => ({ m, i }))));

test('the router was read', () => {
  assert.ok(routes.length > 60, `${routes.length} routes`);
});

test('no dead links: every rail and sidebar address opens a route', () => {
  for (const href of [...MODULES.map((m) => m.href), ...items.map((x) => x.i.href)])
    assert.ok(
      routes.some((r) => r.re.test(path(href))),
      `${href} matches no route`,
    );
});

test('every entry lives in the module that claims its address, so the sidebar never switches under you', () => {
  for (const m of MODULES) assert.equal(moduleFor(m.href)?.id, m.id, m.href);
  for (const { m, i } of items) {
    assert.equal(moduleFor(i.href)?.id, m.id, `${i.href} is listed in ${m.id}`);
    assert.equal(itemFor(m, i.href), i, `${i.href} is not the active entry on its own page`);
  }
});

test('every page of the router is in a module (account pages aside)', () => {
  const own = new Set(['account', 'mcp-consent', 'cli-login']);
  for (const r of routes) {
    if (r.nav === 'account') continue;
    // A sample address for the route: captures filled in, then optional parts dropped.
    let sample = r.re.source.replace(/^\^|\$$/g, '');
    for (let prev = ''; prev !== sample;) {
      prev = sample;
      sample = sample
        .replace(/\((?!\?:)([^()]*)\)(?!\?)/g, (_m, inner: string) => (inner.includes('|') ? inner.split('|')[0] : 'x'))
        .replace(/\((\?:)?[^()]*\)\?/g, '');
    }
    sample = sample.replace(/\\/g, '');
    if (own.has(sample)) continue;
    assert.ok(moduleFor(`#/${sample}`), `${r.re} (${sample}) belongs to no module`);
  }
  // Every sidebar id the router knows has a link that carries it, for the active state.
  const navs = new Set([...MODULES.map((m) => m.id), ...items.map((x) => x.i.nav).filter(Boolean)]);
  for (const r of routes) if (r.nav !== 'account') assert.ok(navs.has(r.nav), `no link for ${r.nav}`);
});

test('the longest prefix wins, and a matching query beats a plain entry', () => {
  // Migrations, branches, backups, the SQL and table editors are all in the Database workspace.
  assert.equal(moduleFor('#/database/~migrations')?.id, 'database');
  assert.equal(moduleFor('#/tables/public.x')?.id, 'database');
  assert.equal(moduleFor('#/backups')?.id, 'database');
  assert.equal(moduleFor('#/mcp')?.id, 'connect');
  assert.equal(moduleFor('#/database/~roles')?.id, 'database');
  assert.equal(moduleFor('#/settings/~storage')?.id, 'storage');
  assert.equal(moduleFor('#/settings/~general')?.id, 'settings');
  assert.equal(moduleFor('#/observability/~logs?q=x')?.id, 'log-explorer');
  assert.equal(moduleFor('#/auth/some-user-id')?.id, 'auth');
  assert.equal(moduleFor('#/account'), null);
  const auth = MODULES.find((m) => m.id === 'auth')!;
  assert.equal(itemFor(auth, '#/auth/~settings?s=auth.mfa')?.label, 'Multi-factor');
  assert.equal(itemFor(auth, '#/auth/~settings')?.label, 'Sign-in methods');
  assert.equal(itemFor(auth, '#/auth/~settings?s=auth.web3')?.label, 'Sign-in methods');
  assert.equal(itemFor(auth, '#/auth/0f8e1c9a-0000-4000-8000-000000000000')?.label, 'Users');
});

test('permissions: a module shows only what the key may open', () => {
  const settings = MODULES.find((m) => m.id === 'settings')!;
  const v = visible(settings, (p) => p === 'project:read');
  assert.deepEqual(
    v?.sections.flatMap((s) => s.items.map((i) => i.label)),
    ['Organisation'],
  );
  // The licence has its own entry in the Platform menu, open to anyone who can read the project.
  const licence = MODULES.find((m) => m.id === 'licence')!;
  assert.equal(licence.href, '#/licence');
  assert.ok(visible(licence, (p) => p === 'project:read'));
  assert.equal(
    visible(
      MODULES.find((m) => m.id === 'auth')!,
      () => false,
    ),
    null,
  );
});

test('each module has its own icon, and every icon exists', () => {
  const icons = new Map<string, string>();
  for (const m of dom.slice(dom.indexOf('const ICONS = {')).matchAll(/^ {2}([a-z]+):\s*'([^']+)'/gm))
    icons.set(m[1], m[2]);
  const seen = new Map<string, string>();
  for (const m of MODULES) {
    assert.ok(icons.has(m.icon), `${m.id}: no icon ${m.icon}`);
    const d = icons.get(m.icon)!;
    assert.ok(!seen.has(d), `${m.id} looks like ${seen.get(d)}`);
    seen.set(d, m.id);
  }
  assert.deepEqual(
    AREAS.map((a) => a.label),
    ['Project', 'Build', 'Develop', 'Observe', 'Platform'],
  );
});
