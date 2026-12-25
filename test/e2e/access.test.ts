/**
 * Browser test for access tokens: create a scoped token in Studio, sign in with it,
 * and see only what it may do.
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
const problems: string[] = [];
const SHOTS = process.env.STUDIO_SCREENSHOTS;

before(async () => {
  s = await freshServer('bauta_test_access_e2e');
  await s.ctx.db.query(`CREATE TABLE public.orders (id serial PRIMARY KEY, item text NOT NULL);
                        INSERT INTO public.orders (item) VALUES ('widget'), ('gadget');`);
  await s.ctx.schema.load();
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1360, height: 900 },
    deviceScaleFactor: SHOTS ? 2 : 1,
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  page = await context.newPage();
  page.on('console', (m) => {
    // A 403 for a page the token may not open is expected and shown to the user.
    if (m.type() === 'error' && !/status of 403/.test(m.text())) problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
});

after(async () => {
  await browser?.close();
  await s?.close();
  assert.deepEqual(problems, [], 'browser reported problems');
});

async function signIn(key: string) {
  await page.goto(`${base}/studio/`);
  await page.getByRole('button', { name: 'Use an access token or the service key' }).click();
  await page.fill('input[name=key]', key);
  await page.click('button[type=submit]');
  await page.waitForSelector('.sidebar');
}

test('create a read-only token in Studio, sign in with it, and see only what it may do', async () => {
  await signIn(await s.ctx.jwt.serviceKey);
  await page.click('.rail a[data-module=settings]');
  await page.click('#context a[data-nav=access]');
  await page.waitForSelector('h1:has-text("Access")');
  await page.getByRole('button', { name: 'Generate new token' }).click();
  const dlg = page.locator('dialog[open]');
  await dlg.locator('input[name=name]').fill('auditor-laptop');
  // Read-only: "read" in every permission group that has it.
  const reads = dlg.locator('[data-group] [data-level=read]');
  assert.ok((await reads.count()) > 0);
  for (const b of await reads.all()) await b.click();
  await dlg.getByRole('button', { name: 'Review' }).click();
  await dlg.locator('.review-list').waitFor();
  assert.doesNotMatch(await dlg.locator('.review-list').innerText(), /: write/);
  await dlg.getByRole('button', { name: 'Generate token' }).click();
  const token = (await page.locator('dialog[open] code[data-new-token]').textContent())!.trim();
  assert.match(token, /^stp_pat_/);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/access-new-token.png` });
  await page.locator('dialog[open]').getByRole('button', { name: 'Done' }).click();
  await page.waitForSelector('td:has-text("auditor-laptop")');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/access.png` });

  await page.locator('.account-btn').click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await signIn(token);
  await page.waitForSelector('.account-btn:has-text("Access token: auditor-laptop")');
  const nav = await page.locator('[data-nav]').evaluateAll((els) => els.map((e) => e.getAttribute('data-nav')));
  assert.ok(nav.includes('database') && nav.includes('logs'), `nav: ${nav.join(',')}`);
  // The table editor is in the Database workspace's menu.
  await page.click('.rail a[data-module=database]');
  await page.locator('#context a[data-nav="tables"]').waitFor();
  assert.ok(!nav.includes('access'), 'no Access page without access:manage');

  // Reading works; changing is refused with a clear message.
  await page.goto(`${base}/studio/#/sql`);
  await page.waitForSelector('.page-header h1');
  const r = await page.evaluate(async (key) => {
    const res = await fetch('/rest/v1/orders?select=item', { headers: { apikey: key } });
    const del = await fetch('/rest/v1/orders?id=eq.1', { method: 'DELETE', headers: { apikey: key } });
    return { rows: await res.json(), del: del.status, msg: (await del.json()).message };
  }, token);
  assert.equal(r.rows.length, 2);
  assert.equal(r.del, 403);
  assert.match(r.msg, /data:write/);

  // Deployments (M4.6): a read-only token sees the history but cannot record a deployment.
  await page.goto(`${base}/studio/#/deployments`);
  await page.waitForSelector('h1:has-text("Deployments")');
  await page.locator('tr', { hasText: 'Server start' }).first().waitFor();
  const post = await page.evaluate(async (key) => {
    const res = await fetch('/admin/v1/deployments', {
      method: 'POST',
      headers: { apikey: key, 'content-type': 'application/json' },
      body: JSON.stringify({ version: '1.0.0', status: 'succeeded' }),
    });
    return res.status;
  }, token);
  assert.equal(post, 403);

  await page.goto(`${base}/studio/#/access`);
  await page.waitForSelector('.error-card:has-text("access:manage")');
  const audit = await s.ctx.db.query(`SELECT actor FROM bauta.audit_log WHERE action = 'token.create'`);
  assert.equal(audit.rows[0].actor, 'service_role');
});

test('a token that may read rows but not the schema is not offered the table editor', async () => {
  const r = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/tokens',
    headers: { apikey: await s.ctx.jwt.serviceKey },
    payload: { name: 'rows-only', scopes: ['data:read'] },
  });
  assert.equal(r.statusCode, 201, r.body);
  await page.locator('.account-btn').click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await signIn(r.json().token);
  // The Database workspace, if this token sees it at all, has no table editor in its menu.
  if (await page.locator('.rail a[data-module=database]').count()) {
    await page.click('.rail a[data-module=database]');
    await page.locator('#context').waitFor();
  }
  const nav = await page.locator('[data-nav]').evaluateAll((els) => els.map((e) => e.getAttribute('data-nav')));
  assert.ok(!nav.includes('tables'), `the table editor needs project:read too; nav: ${nav.join(',')}`);
});
