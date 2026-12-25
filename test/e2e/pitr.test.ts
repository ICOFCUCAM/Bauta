/**
 * Browser test for point-in-time recovery in Studio: WAL streaming status, a restore point
 * created and recovered to, and a recovery drill, all through the UI.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import pg from 'pg';
import { chromium, type Browser, type Page } from 'playwright';
import type { Server } from '../../src/server.js';
import { freshServer } from '../integration/helpers.js';

const DB = 'bauta_test_pitr_e2e';
const SLOT = 'bauta_test_pitr_e2e';
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
let s: Server;
let base: string;
let browser: Browser;
let page: Page;
const problems: string[] = [];
const SHOTS = process.env.STUDIO_SCREENSHOTS;

async function admin(sql: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: ADMIN_URL });
  await c.connect();
  try {
    return await c.query(sql, params);
  } finally {
    await c.end();
  }
}

before(async () => {
  await rm(`/tmp/bauta-test-backups-${DB}`, { recursive: true, force: true });
  await admin(
    `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = $1 AND NOT active`,
    [SLOT],
  );
  s = await freshServer(DB, {
    PITR_ENABLED: 'true',
    PITR_SLOT: SLOT,
    PITR_BASE_SCHEDULE: '@yearly',
    PITR_DRILL_SCHEDULE: 'off',
  });
  await s.ctx.db.query(`CREATE TABLE public.invoices (id serial PRIMARY KEY, total numeric NOT NULL)`);
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1 });
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  await page.goto(`${base}/studio/`);
  await page.getByRole('button', { name: 'Use an access token or the service key' }).click();
  await page.fill('input[name=key]', await s.ctx.jwt.serviceKey);
  await page.click('button[type=submit]');
  await page.waitForSelector('.page-header h1');
});

after(async () => {
  await browser?.close();
  await s?.close();
  for (const k of ['PITR_ENABLED', 'PITR_SLOT', 'PITR_BASE_SCHEDULE', 'PITR_DRILL_SCHEDULE']) delete process.env[k];
  await admin(`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = $1`, [
    SLOT,
  ]).catch(() => {});
  await rm(`/tmp/bauta-test-backups-${DB}`, { recursive: true, force: true });
  assert.deepEqual(problems, [], 'browser reported problems');
});

test('point-in-time recovery in Studio: streaming, restore point, recovery, drill', async () => {
  // Wait for streaming and the automatic first base backup.
  const end = Date.now() + 120_000;
  while (!(await s.pitr.window()).from) {
    assert.ok(Date.now() < end, 'the first base backup was not taken');
    await s.pitr.tick();
    await new Promise((r) => setTimeout(r, 300));
  }
  await s.ctx.db.query(`INSERT INTO public.invoices (total) SELECT g FROM generate_series(1, 20) g`);

  await page.goto(`${base}/studio/#/backups`);
  await page.waitForSelector('h2:has-text("Point-in-time recovery")');
  await page.waitForSelector('.stat.good:has-text("WAL stream")');

  await page.getByRole('button', { name: 'Create restore point…' }).click();
  const dlg = page.locator('dialog[open]');
  await dlg.locator('input[name=name]').fill('before the invoice cleanup');
  await dlg.getByRole('button', { name: 'Create' }).click();
  await page.waitForSelector('td:has-text("before the invoice cleanup")');
  await s.ctx.db.query(`DELETE FROM public.invoices`);

  // Prepare a folder from the restore point (switch over by hand).
  await page.getByRole('button', { name: 'Recover to this point…' }).click();
  const rdlg = page.locator('dialog[open]');
  await rdlg.locator('select[name=action]').selectOption('Prepare a folder and switch over by hand');
  await rdlg.getByRole('button', { name: 'Start' }).click();
  await page.waitForSelector('li:has-text("restore point \\"before the invoice cleanup\\"") .badge.good', {
    timeout: 120_000,
  });
  await page.waitForSelector('li:has-text("WAL segments copied, without gaps")');

  // One-click restore into a new database: done, or refused with the reason (no server binaries, root).
  await page.getByRole('button', { name: 'Recover to this point…' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Start' }).click();
  await page.waitForSelector(
    'li:has(strong:text("Restore into a new database")) .badge.good, .toast:has-text("A restore runs the recovered database")',
    { timeout: 180_000 },
  );
  if (await page.locator('.toast:has-text("A restore runs the recovered database")').count()) {
    // The refusal is an expected 409; the browser logs it as a failed resource load.
    const i = problems.findIndex((p) => p.includes('status of 409'));
    if (i >= 0) problems.splice(i, 1);
  }

  await page.getByRole('button', { name: 'Run recovery drill' }).click();
  await page.waitForSelector('li:has(strong:text("Drill")) .badge:not(:has-text("running"))', { timeout: 180_000 });
  const drill = (await s.pitr.recoveries()).find((r) => r.kind === 'drill')!;
  assert.ok(['completed', 'skipped'].includes(drill.state), `${drill.state}: ${drill.error}`);
  // Measured objectives (M2.4): the stream's lag, and the drill's time once one has passed.
  await page.waitForSelector('#pitr-objectives');
  const card = page.getByRole('region', { name: 'Measured recovery objectives' });
  assert.match(await card.innerText(), /RPO on this host/);
  if (drill.state === 'completed') {
    await page.waitForSelector('section.card[aria-labelledby="pitr-objectives"] .stat:has-text("RTO, last drill")', {
      timeout: 30_000,
    });
  }
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/pitr.png`, fullPage: true });
  for (const r of await s.pitr.recoveries()) if (r.directory) await rm(r.directory, { recursive: true, force: true });
});
