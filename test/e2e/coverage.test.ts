/**
 * Browser tests for Studio pages that had none: the SQL gallery marking templates this database
 * server can't run, the vector bucket, bucket and index pages, and an analytics bucket's page.
 * Real Chromium against a running server; any console error or page error fails the run.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Browser, type Page } from 'playwright';
import type { Server } from '../../src/server.js';
import { freshServer } from '../integration/helpers.js';

let s: Server;
let base: string;
let browser: Browser;
let page: Page;
let serviceKey: string;
const problems: string[] = [];

before(async () => {
  s = await freshServer('bauta_test_studio_coverage', { SENTINEL_ALLOWLIST: '127.0.0.1' });
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  serviceKey = await s.ctx.jwt.serviceKey;
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('dialog', (d) => {
    problems.push(`native ${d.type()}: ${d.message()}`);
    void d.dismiss();
  });
  await page.goto(`${base}/studio/`);
  await page.getByRole('button', { name: 'Use an access token or the service key' }).click();
  await page.fill('input[name=key]', serviceKey);
  await page.click('button[type=submit]');
  await page.waitForSelector('h1:has-text("Overview")');
});

after(async () => {
  await browser?.close();
  await s?.close();
  assert.deepEqual(problems, [], 'browser reported problems');
});

async function go(route: string) {
  await page.goto(`${base}/studio/#/${route}`);
  await page.waitForSelector('.page-header h1, .empty, .split');
  await page.waitForLoadState('networkidle');
}
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.ok(r.ok, `${path}: ${r.status} ${await r.clone().text()}`);
  return r.json();
};

test('SQL gallery: dbdev is marked unavailable and cannot be opened; others still open', async () => {
  await go('sql');
  await page.getByRole('button', { name: 'Templates & quickstarts' }).click();
  const gallery = page.locator('dialog[open]');
  const dbdev = gallery.locator('.template-card[data-template="install-dbdev"]');
  // The server's extensions arrive after the gallery opens.
  await dbdev.locator('.template-unavailable').waitFor();
  assert.match(
    (await dbdev.locator('.template-unavailable').textContent()) ?? '',
    /the http and pg_tle extensions are not installed/,
  );
  assert.match((await dbdev.getAttribute('class')) ?? '', /unavailable/);
  await dbdev.click();
  await gallery.locator('pre.code-preview:has-text("pgtle.install_extension")').waitFor();
  assert.equal(await gallery.getByRole('button', { name: 'Open in a new tab' }).isDisabled(), true);
  await dbdev.dispatchEvent('dblclick');
  assert.equal(await page.locator('dialog[open]').count(), 1, 'a double click does not open it either');
  // A template this server can run stays available.
  const table = gallery.locator('.template-card[data-template="create-table"]');
  assert.equal(await table.locator('.template-unavailable').count(), 0);
  await table.click();
  assert.equal(await gallery.getByRole('button', { name: 'Open in a new tab' }).isDisabled(), false);
  await gallery.getByRole('button', { name: 'Open in a new tab' }).click();
  assert.match(await page.locator('textarea.sql-editor').inputValue(), /create table public\.projects/);
});

test('vectors (187, 188): the bucket list, a bucket with its indexes, an index with its vectors', async () => {
  await go('storage/~vectors');
  await page.waitForSelector('text=No vector buckets yet');
  await page.getByRole('button', { name: 'New vector bucket' }).click();
  await page.locator('dialog[open] input[name="name"]').fill('embeddings');
  await page.locator('dialog[open]').getByRole('button', { name: 'Create' }).click();
  await page.waitForURL(/#\/storage\/~vectors\?bucket=embeddings/);
  await page.waitForSelector('text=No indexes.');
  const vec = (op: string, body: unknown) => api('POST', `/storage/v1/vector/${op}`, body);
  await vec('CreateIndex', {
    vectorBucketName: 'embeddings',
    indexName: 'docs',
    dataType: 'float32',
    dimension: 3,
    distanceMetric: 'cosine',
  });
  await vec('PutVectors', {
    vectorBucketName: 'embeddings',
    indexName: 'docs',
    vectors: [
      { key: 'a', data: { float32: [1, 0, 0] }, metadata: { lang: 'en' } },
      { key: 'b', data: { float32: [0.9, 0.1, 0] }, metadata: { lang: 'no' } },
      { key: 'c', data: { float32: [0, 0, 1] }, metadata: { lang: 'en' } },
    ],
  });
  // The list counts them.
  await go('storage/~vectors');
  const row = page.locator('table.grid tbody tr', { hasText: 'embeddings' });
  await row.waitFor();
  assert.deepEqual(
    await row
      .locator('td')
      .allTextContents()
      .then((t) => t.slice(0, 3)),
    ['embeddings', '1', '3'],
  );
  // The bucket lists the index; the index page lists vectors and finds similar ones.
  await row.getByRole('link', { name: 'embeddings' }).click();
  const ix = page.locator('table.grid tbody tr', { hasText: 'docs' });
  await ix.waitFor();
  assert.match((await ix.textContent()) ?? '', /3.*cosine.*3/);
  await go('storage/~vectors?bucket=embeddings&index=docs');
  await page.locator('table.grid tbody tr', { hasText: 'b' }).first().waitFor();
  assert.equal(await page.locator('table.grid tbody tr').count(), 3);
  await page
    .locator('table.grid tbody tr')
    .filter({ hasText: /^a/ })
    .getByRole('button', { name: 'Find similar' })
    .click();
  await page.waitForSelector('h2:has-text("Nearest to a")');
});

test('analytics bucket (193): its page shows the connection and its namespaces, and deletes it', async () => {
  await api('POST', '/admin/v1/storage/analytics-buckets', { name: 'lake' });
  await api('POST', '/storage/v1/iceberg/v1/lake/namespaces', { namespace: ['sales'] });
  await go('storage/~analytics');
  await page.getByRole('link', { name: 'lake' }).click();
  await page.waitForURL(/#\/storage\/~analytics\?bucket=lake/);
  await page.waitForSelector('h1:has-text("lake")');
  await page.waitForSelector(`dd code:has-text("${base}/storage/v1/iceberg")`);
  await page.waitForSelector('text=Namespaces: sales. No tables yet');
  await page.getByRole('button', { name: 'Delete bucket' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Delete' }).click();
  await page.waitForURL(/#\/storage\/~analytics$/);
  const left = (await api('GET', '/admin/v1/storage/analytics-buckets')) as { name: string }[];
  assert.deepEqual(
    left.map((b) => b.name),
    [],
  );
});
