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

test('projects (M4.7): a single-project server says so and shows how to add and delete one', async () => {
  await go('projects');
  await page.waitForSelector('h1:has-text("Projects")');
  await page.locator('[data-card="projects"]').getByText('This server runs one project.').waitFor();
  await page.locator('code', { hasText: 'bauta deploy remove-project' }).waitFor();
  // New project: a dialog asking for a name and a domain, the rest under More options.
  await page.locator('[data-action="new-project"]').click();
  const dlg = page.locator('dialog.dialog');
  await dlg.locator('h2', { hasText: 'New project' }).waitFor();
  const copy = dlg.locator('button', { hasText: 'Copy command' });
  assert.equal(await copy.isDisabled(), true);
  await dlg.getByLabel('Name').fill('shop');
  await dlg.getByLabel('Domain').fill('api.shop.example.com');
  assert.equal(
    await dlg.locator('[data-command]').textContent(),
    'bauta deploy add-project shop --domain api.shop.example.com --dir deploy',
  );
  assert.equal(await copy.isDisabled(), false);
  assert.equal(await dlg.getByLabel('App memory').isVisible(), false);
  await dlg.locator('summary', { hasText: 'More options' }).click();
  await dlg.getByLabel('App memory').fill('2g');
  assert.match((await dlg.locator('[data-command]').textContent()) ?? '', /--memory 2g/);
  await dlg.locator('button', { hasText: 'Close' }).click();
  await dlg.waitFor({ state: 'detached' });
});

test('licence: its own entry in the Platform menu, and a header reminder while none is active', async () => {
  await go('projects');
  await page.locator('.rail a[data-module="licence"], .side a[href="#/licence"]').first().click();
  await page.waitForSelector('h1:has-text("Licence")');
  assert.match(page.url(), /#\/licence$/);
  // Without an active licence the header says so, one click from activating one.
  await go('projects');
  const chip = page.locator('a.licence-chip');
  assert.match((await chip.textContent()) ?? '', /No licence/);
  await chip.click();
  await page.waitForSelector('h1:has-text("Licence")');
});

test('organisation (M4.6, M4.7): label a linked project with its environment, then remove the label', async () => {
  const created = (await api('POST', '/admin/v1/org/projects', {
    name: 'Shop staging',
    url: 'https://staging.example.com',
  })) as { id: string };
  await go('organisation');
  const row = page.locator('tr', { hasText: 'Shop staging' });
  await row.getByRole('button', { name: 'Environment of Shop staging' }).click();
  await page.locator('dialog[open] input[name="environment"]').fill('staging');
  await page.locator('dialog[open]').getByRole('button', { name: 'Save' }).click();
  await row.locator('.badge', { hasText: 'staging' }).waitFor();
  const env = (await api('GET', '/admin/v1/environments')) as { environments: { name: string; kind: string }[] };
  assert.ok(env.environments.some((e) => e.kind === 'project' && e.name === 'staging'));
  await row.getByRole('button', { name: 'Environment of Shop staging' }).click();
  await page.locator('dialog[open] input[name="environment"]').fill('');
  await page.locator('dialog[open]').getByRole('button', { name: 'Save' }).click();
  await row.getByText('—', { exact: true }).waitFor();
  const gone = await fetch(`${base}/admin/v1/org/projects/${created.id}`, {
    method: 'DELETE',
    headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}` },
  });
  assert.equal(gone.status, 204);
});

test('OPALAVA and decisions (M4.7): not connected, nothing is sent, and the inbox is empty', async () => {
  await go('opalava');
  await page.waitForSelector('h2:has-text("Not connected")');
  await page.getByText('Nothing is sent anywhere while BautaBase is not connected.').waitFor();
  await page.getByRole('button', { name: 'Connect' }).waitFor();
  await go('decisions');
  await page.waitForSelector('h1:has-text("Security decisions")');
  await page.getByText('Nothing waiting.').waitFor();
  await page.getByText('No decisions yet.').waitFor();
});

test('compliance (M4.7): generate an evidence pack, download it, and see it listed', async () => {
  await go('compliance');
  await page.waitForSelector('h2:has-text("Generate an evidence pack")');
  const download = page.waitForEvent('download');
  await page.locator('form[aria-label="Evidence pack period"] button').click();
  const file = await download;
  assert.match(file.suggestedFilename(), /\.json$|\.zip$|evidence/);
  await page
    .locator('[role=status], .toast', { hasText: /Evidence pack .* generated/ })
    .first()
    .waitFor();
  await page.waitForFunction(() => !document.body.textContent?.includes('No evidence pack yet.'));
});
