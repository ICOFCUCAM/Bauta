import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import { renderHomepage, siteDir, siteRoutes, SITE_CSP, SITE_PAGES } from '../../src/site/serve.js';
import { VERSION } from '../../src/version.js';

const html = readFileSync(path.join(siteDir(), 'index.html'), 'utf8');
const repoRoot = path.resolve(siteDir(), '..');
const REPO = 'https://github.com/ICOFCUCAM/stopalava';

async function app(opts: { studio: boolean; statusPage: boolean }) {
  const a = Fastify();
  siteRoutes(a, opts);
  await a.ready();
  return a;
}

test('homepage: served at / with a strict CSP and the running version', async () => {
  const a = await app({ studio: true, statusPage: false });
  const res = await a.inject({ method: 'GET', url: '/' });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'] as string, /text\/html/);
  assert.equal(res.headers['content-security-policy'], SITE_CSP);
  assert.match(SITE_CSP, /script-src 'self'/);
  assert.doesNotMatch(SITE_CSP, /unsafe/);
  assert.match(res.body, new RegExp(`Stopalava ${VERSION.replace(/\./g, '\\.')}`));
  await a.close();
});

test('homepage: links to Studio and the status page only when they are turned on', () => {
  const on = renderHomepage(html, { studio: true, statusPage: true });
  assert.match(on, /href="\/studio\/"/);
  assert.match(on, /href="\/status"/);
  const off = renderHomepage(html, { studio: false, statusPage: false });
  assert.doesNotMatch(off, /\/studio\//);
  assert.doesNotMatch(off, /href="\/status"/);
  assert.doesNotMatch(off, /<!--(studio|status)-->/);
});

test('homepage: assets have the right types, and nothing outside the site folder is served', async () => {
  const a = await app({ studio: false, statusPage: false });
  const css = await a.inject({ method: 'GET', url: '/site/site.css' });
  assert.equal(css.statusCode, 200);
  assert.match(css.headers['content-type'] as string, /text\/css/);
  const font = await a.inject({ method: 'GET', url: '/site/fonts/instrument-sans.woff2' });
  assert.equal(font.statusCode, 200);
  assert.equal(font.headers['content-type'], 'font/woff2');
  for (const url of [
    '/site/../package.json',
    '/site/%2e%2e/package.json',
    '/site/index.html',
    '/site/fonts/LICENSE.txt',
  ])
    assert.equal((await a.inject({ method: 'GET', url })).statusCode, 404, url);
  await a.close();
});

const homeIds = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));

/** Every href on a page must lead somewhere that exists: an id, a site file, a route or a repo file. */
function checkLinks(source: string, where: string) {
  const page = renderHomepage(source, { studio: true, statusPage: true });
  const hrefs = [...page.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  const ids = new Set([...page.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const local = new Set(['/', '/studio/', '/status', '/openapi.json', ...Object.keys(SITE_PAGES)]);
  for (const href of hrefs) {
    if (href.startsWith('#')) assert.ok(ids.has(href.slice(1)), `${where}: no element with id ${href}`);
    else if (href.startsWith('/#')) assert.ok(homeIds.has(href.slice(2)), `${where}: homepage has no id ${href}`);
    else if (href.startsWith('/site/')) assert.ok(existsSync(path.join(siteDir(), href.slice(6))), href);
    else if (href.startsWith('/')) {
      // A route, optionally with a heading on that page (/docs/features#6-database-webhooks).
      const [route, anchor] = href.split('#');
      assert.ok(local.has(route), `unknown local link ${href}`);
      if (anchor) {
        const target = readFileSync(path.join(siteDir(), 'pages', `${SITE_PAGES[route]}.html`), 'utf8');
        assert.ok(target.includes(` id="${anchor}"`), `${where}: ${route} has no id ${anchor}`);
      }
    } else if (href.startsWith(`${REPO}/blob/main/`) || href.startsWith(`${REPO}/tree/main/`)) {
      const rel = href.slice(`${REPO}/blob/main/`.length).split('#')[0];
      assert.ok(existsSync(path.join(repoRoot, rel)), `missing file for ${href}`);
    } else if (href.startsWith(`${REPO}#`)) {
      const anchor = href.slice(REPO.length + 1);
      const readme = readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
      const slugs = [...readme.matchAll(/^#+ (.+)$/gm)].map((m) =>
        m[1]
          .toLowerCase()
          .replace(/[^\w\s-]/g, '')
          .trim()
          .replace(/\s+/g, '-'),
      );
      assert.ok(slugs.includes(anchor), `README has no #${anchor}`);
    } else if ([REPO, `${REPO}/issues`].includes(href)) {
      // The shared header and footer still link the repository (pending the licensing changes).
    } else if (where.startsWith('/docs') && /^(https:\/\/|mailto:)/.test(href)) {
      // The documentation links out to providers, specifications and tools; the marketing pages may not.
      assert.ok(!href.startsWith(`${REPO}/`), `${where}: links into the private repository: ${href}`);
    } else assert.fail(`${where}: unexpected external link ${href}`);
  }
}

test('homepage: every link goes somewhere that exists', () => checkLinks(html, 'homepage'));

test('homepage: tabs, menu and copy button are wired to elements that exist', () => {
  for (const m of html.matchAll(/aria-controls="([^"]+)"/g)) assert.match(html, new RegExp(`id="${m[1]}"`));
  for (const m of html.matchAll(/data-copy="#([^"]+)"/g)) assert.match(html, new RegExp(`id="${m[1]}"`));
  assert.doesNotMatch(html, /<script(?![^>]*src=)[^>]*>/, 'no inline scripts (the CSP forbids them)');
  assert.doesNotMatch(html, /\sstyle="/, 'no inline styles (the CSP forbids them)');
  for (const m of html.matchAll(/<img\b[^>]*>/g)) {
    assert.match(m[0], /\salt="[^"]{20,}"/, `image without a real description: ${m[0]}`);
    assert.match(m[0], /\swidth="\d+"[\s\S]*\sheight="\d+"/, `image without dimensions: ${m[0]}`);
    const src = /src="\/site\/([^"]+)"/.exec(m[0])?.[1];
    assert.ok(src && existsSync(path.join(siteDir(), src)), `missing image ${src}`);
  }
});

test('homepage hero: the architecture stays within its performance budget', () => {
  const start = html.indexOf('<figure class="hx-arch"');
  const end = html.indexOf('</figure>', start);
  assert.ok(start > 0 && end > start, 'the hero architecture is on the page');
  const unit = html.slice(start, end);
  // Drawn with inline SVG and CSS only: no raster images, no external references, small enough to inline.
  assert.doesNotMatch(
    unit,
    /<img\b|<image\b|url\(https?:|href="https?:/,
    'no images or remote assets in the hero architecture',
  );
  const bytes = Buffer.byteLength(unit, 'utf8');
  assert.ok(bytes < 40_000, `the hero architecture markup is ${bytes} bytes; the budget is 40000`);
  // Filters are the expensive part of SVG rendering; keep them few.
  const filters = (unit.match(/<filter\b/g) ?? []).length;
  assert.ok(filters <= 4, `${filters} SVG filters; the budget is 4`);
});

test('homepage hero: the architecture is described in words and its drawing is decorative', () => {
  const start = html.indexOf('<figure class="hx-arch"');
  const unit = html.slice(start, html.indexOf('</figure>', start) + '</figure>'.length);
  assert.match(unit, /aria-labelledby="hx-arch-cap"/);
  const caption = /<figcaption id="hx-arch-cap"[^>]*>([\s\S]*?)<\/figcaption>/.exec(unit)?.[1] ?? '';
  for (const word of ['Sentinel', 'PostgreSQL', 'Auth', 'Storage', 'Realtime', 'Edge Functions', 'Webhooks'])
    assert.match(caption, new RegExp(word), `the caption names ${word}`);
  for (const m of unit.matchAll(/<svg\b[^>]*>/g)) assert.match(m[0], /aria-hidden="true"/, `decorative: ${m[0]}`);
});

test('architecture art: the generated SVGs are current, and every docs diagram link resolves', async () => {
  const { execFileSync } = await import('node:child_process');
  // Throws (non-zero exit) if any file differs from what scripts/brand-art.mjs would write.
  execFileSync(process.execPath, [path.join(repoRoot, 'scripts/brand-art.mjs'), '--check'], { stdio: 'pipe' });
  const docs = path.join(repoRoot, 'docs');
  const { readdirSync } = await import('node:fs');
  for (const f of readdirSync(docs).filter((n) => n.endsWith('.md'))) {
    const md = readFileSync(path.join(docs, f), 'utf8');
    for (const m of md.matchAll(/\]\((images\/architecture\/[^)]+\.svg)\)/g))
      assert.ok(existsSync(path.join(docs, m[1])), `${f} links a missing diagram ${m[1]}`);
  }
  for (const m of html.matchAll(/src="\/site\/(art\/[^"]+\.svg)"/g))
    assert.ok(existsSync(path.join(siteDir(), m[1])), `homepage links a missing illustration ${m[1]}`);
});

test('inner pages: generated, served with the site CSP, linked and illustrated with files that exist', async () => {
  const { execFileSync } = await import('node:child_process');
  // Throws (non-zero exit) if any page differs from what scripts/site-pages.mjs would write.
  execFileSync(process.execPath, [path.join(repoRoot, 'scripts/site-pages.mjs'), '--check'], { stdio: 'pipe' });
  const a = await app({ studio: false, statusPage: false });
  for (const [route, slug] of Object.entries(SITE_PAGES)) {
    const source = readFileSync(path.join(siteDir(), 'pages', `${slug}.html`), 'utf8');
    checkLinks(source, route);
    for (const m of source.matchAll(/src="\/site\/([^"]+)"/g))
      assert.ok(existsSync(path.join(siteDir(), m[1])), `${route} uses a missing file ${m[1]}`);
    // No inline styles or scripts: the CSP would block them.
    assert.doesNotMatch(source, /\sstyle=|<script(?![^>]*\ssrc=)/, `${route} has inline style or script`);
    assert.equal((source.match(/<h1[\s>]/g) ?? []).length, 1, `${route} needs exactly one h1`);
    for (const img of source.matchAll(/<img\b[^>]*>/g))
      assert.match(img[0], /\salt="[^"]{12,}"/, `${route}: ${img[0]}`);
    const res = await a.inject({ method: 'GET', url: route });
    assert.equal(res.statusCode, 200, route);
    assert.equal(res.headers['content-security-policy'], SITE_CSP);
    assert.match(res.body, /aria-current="page"/, `${route} marks itself in the navigation`);
    assert.doesNotMatch(res.body, /href="\/studio\/"/, `${route} links Studio while it is off`);
  }
  await a.close();
});
