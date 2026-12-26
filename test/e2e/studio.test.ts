/**
 * Browser tests for Studio: real Chromium against a running server.
 * Any console error, CSP violation, uncaught exception or native dialog
 * (e.g. an injected alert) fails the run.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import type { Server } from '../../src/server.js';
import { freshServer } from '../integration/helpers.js';
import { generateSigningKey, signLicence } from '../../src/licensing/format.js';
import { trustKeyForTests } from '../../src/licensing/keys.js';

let s: Server;
let base: string;
let browser: Browser;
let page: Page;
let serviceKey: string;
const problems: string[] = [];
const SHOTS = process.env.STUDIO_SCREENSHOTS;

before(async () => {
  // Every request comes from 127.0.0.1: without this the run trips Sentinel's per-IP rate limit.
  s = await freshServer('bauta_test_studio', {
    FUNCTIONS_DIR: '/tmp/bauta-test-functions-studio',
    SENTINEL_ALLOWLIST: '127.0.0.1',
  });
  await s.ctx.db.query(`
    CREATE TABLE public.projects (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name text NOT NULL,
      budget numeric,
      meta jsonb NOT NULL DEFAULT '{}',
      active boolean NOT NULL DEFAULT true
    );
    INSERT INTO public.projects (name, budget, meta) VALUES
      ('Apollo', 12000, '{"owner":"ada"}'),
      ('Gemini', 8000, '{"owner":"grace"}'),
      ('<img src=x onerror=alert(1)>', 1, '{"x":"<script>alert(2)</script>"}');
  `);
  await s.ctx.schema.load();
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  serviceKey = await s.ctx.jwt.serviceKey;

  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1 });
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('dialog', (d) => {
    // Studio uses <dialog> elements; a native dialog means something unexpected ran (e.g. alert()).
    if (d.type() !== 'prompt') problems.push(`native ${d.type()}: ${d.message()}`);
    void d.dismiss();
  });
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

async function shot(name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

/** Fill the open <dialog> form by label text and submit it. */
async function fillDialog(values: Record<string, string | boolean>, submit: string) {
  const dlg = page.locator('dialog[open]');
  for (const [label, value] of Object.entries(values)) {
    const field = dlg.locator('label', { hasText: label }).locator('input, textarea, select').first();
    if (typeof value === 'boolean') await field.setChecked(value);
    else if ((await field.evaluate((el) => el.tagName)) === 'SELECT') await field.selectOption(value);
    else await field.fill(value);
  }
  await dlg.getByRole('button', { name: submit }).click();
  await page.waitForLoadState('networkidle');
}

test('Studio pages are served with a strict Content-Security-Policy', async () => {
  const res = await fetch(`${base}/studio/`);
  const csp = res.headers.get('content-security-policy') ?? '';
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.equal((await fetch(`${base}/studio/../package.json`)).status, 404);
  // Traversal attempts never serve a file (Sentinel may block them before routing).
  assert.ok([403, 404].includes((await fetch(`${base}/studio/app/..%2f..%2fpackage.json`)).status));
});

test('sign-in rejects a wrong key and accepts the service key', async () => {
  await page.goto(`${base}/studio/`);
  await page.getByRole('button', { name: 'Use an access token or the service key' }).click();
  await page.fill('input[name=key]', await s.ctx.jwt.anonKey);
  await page.click('button[type=submit]');
  await page.waitForSelector('text=That is not a valid access token or service_role key.');
  // The rejected key's 403 is logged by the browser; that one is expected.
  problems.splice(0, problems.length, ...problems.filter((p) => !/status of 403/.test(p)));
  await shot('login');
  await page.fill('input[name=key]', serviceKey);
  await page.click('button[type=submit]');
  await page.waitForSelector('h1:has-text("Overview")');
  await shot('overview');
});

test('a server error on reload keeps the session and offers to retry', async () => {
  await page.route('**/admin/v1/me', (r) =>
    r.fulfill({
      status: 503,
      contentType: 'application/json',
      body: '{"error":"unavailable","message":"Database is restarting"}',
    }),
  );
  await page.reload();
  await page.waitForSelector("text=Can't reach BautaBase");
  // The browser logs the 503 itself; that one is expected.
  problems.splice(0, problems.length, ...problems.filter((p) => !/status of 503/.test(p)));
  assert.ok(await page.evaluate(() => Object.keys(sessionStorage).length > 0), 'the key was kept');
  await page.unroute('**/admin/v1/me');
  await page.getByRole('button', { name: 'Retry' }).click();
  await page.waitForSelector('.page-header h1');
});

test('table editor: data renders as text, insert, edit, filter, delete, enable RLS', async () => {
  await go('tables/projects');
  await page.waitForSelector('table.grid tbody tr');
  // The XSS payloads are shown literally and never executed.
  await page.waitForSelector('td:has-text("<img src=x onerror=alert(1)>")');
  assert.equal(await page.locator('table.grid img').count(), 0);
  await shot('table-editor');

  // Invalid JSON is caught in the form, which stays open with what was typed.
  await page.getByRole('button', { name: 'Insert row' }).click();
  await fillDialog({ 'name ·': 'Mercury', 'budget ·': '500', 'meta ·': '{"owner": katherine}' }, 'Insert');
  await page.waitForSelector('dialog[open] [role=alert]:has-text("must be valid JSON")');
  assert.equal(await page.locator('dialog[open] input[name=name]').inputValue(), 'Mercury');
  await fillDialog({ 'meta ·': '{"owner":"katherine"}' }, 'Insert');
  await page.waitForSelector('td:has-text("Mercury")');

  const row = page.locator('tr', { hasText: 'Mercury' });
  await row.getByRole('button', { name: 'Edit row' }).click();
  await fillDialog({ 'name ·': 'Mercury 7' }, 'Save');
  await page.waitForSelector('td:has-text("Mercury 7")');

  await page.locator('select[aria-label="Filter column"]').selectOption('name');
  await page.locator('select[aria-label="Operator"]').selectOption('ilike');
  await page.fill('input[aria-label="Filter value"]', '*merc*');
  await page.getByRole('button', { name: 'Filter' }).click();
  await page.waitForFunction(() => document.querySelectorAll('table.grid tbody tr').length === 1);

  // A filter that matches nothing says so, rather than calling the table empty.
  await page.fill('input[aria-label="Filter value"]', '*zzz-no-match*');
  await page.getByRole('button', { name: 'Filter' }).click();
  await page.waitForSelector('text=Nothing matches the filter or search.');
  await page.fill('input[aria-label="Filter value"]', '*merc*');
  await page.getByRole('button', { name: 'Filter' }).click();
  await page.waitForFunction(() => document.querySelectorAll('table.grid tbody tr').length === 1);

  await page.locator('tr', { hasText: 'Mercury 7' }).getByRole('button', { name: 'Delete row' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Delete' }).click();
  await page.waitForSelector('text=No rows.');
  const left = await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.projects`);
  assert.equal(left.rows[0].n, 3);

  await page.getByRole('button', { name: 'Enable RLS' }).click();
  await page.waitForSelector('.badge:has-text("RLS on")');
  const rls = await s.ctx.db.query(`SELECT relrowsecurity FROM pg_class WHERE relname = 'projects'`);
  assert.equal(rls.rows[0].relrowsecurity, true);
});

test('table editor: import CSV, advanced AND/OR filters, foreign-key picker', async () => {
  await s.ctx.db.query(`
    CREATE TABLE public.crew (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL, role text, project_id bigint REFERENCES public.projects(id));
    GRANT ALL ON public.crew TO service_role;
  `);
  await s.ctx.schema.load();
  await go('tables/crew');
  await page.getByRole('button', { name: 'Import' }).click();
  await page.fill(
    'textarea[aria-label="CSV or tab-separated rows"]',
    'name,role,unknown_col\n"Hamilton, M.",lead,x\nJohnson,analyst,y\nVaughan,analyst,z',
  );
  await page.waitForSelector('dialog[open] :text("3 rows")');
  await page.waitForSelector('dialog[open] .callout:has-text("unknown_col")');
  await page.locator('dialog[open]').getByRole('button', { name: 'Import' }).click();
  await page.waitForSelector('td:has-text("Hamilton, M.")');
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.crew`)).rows[0].n, 3);

  // Advanced filters: name = Johnson OR name = Vaughan, AND role = analyst.
  await page.getByRole('button', { name: /Conditions/ }).click();
  await page.locator('.adv-actions').getByRole('button', { name: 'Group' }).click();
  const group = page.locator('.adv-group');
  await group.locator('select[aria-label="Column"]').nth(0).selectOption('name');
  await group.locator('input[aria-label="Value"]').nth(0).fill('Johnson');
  await group.locator('select[aria-label="Column"]').nth(1).selectOption('name');
  await group.locator('input[aria-label="Value"]').nth(1).fill('Vaughan');
  await page.locator('select[aria-label="Filter column"]').selectOption('role');
  await page.fill('input[aria-label="Filter value"]', 'analyst');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await page.waitForFunction(() => document.querySelectorAll('table.grid tbody tr').length === 2);
  await group.locator('input[aria-label="Value"]').nth(1).fill('Nobody');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await page.waitForFunction(() => document.querySelectorAll('table.grid tbody tr').length === 1);
  // Conditions alone that match nothing: the table isn't "empty".
  await page.fill('input[aria-label="Filter value"]', '');
  await group.locator('input[aria-label="Value"]').nth(0).fill('Nobody');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await page.waitForSelector('text=Nothing matches the filter or search.');
  await group.locator('input[aria-label="Value"]').nth(0).fill('Johnson');
  await page.fill('input[aria-label="Filter value"]', 'analyst');
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await page.waitForFunction(() => document.querySelectorAll('table.grid tbody tr').length === 1);

  // The foreign key field suggests rows of the referenced table.
  await page.getByRole('button', { name: 'Insert row' }).click();
  await page.waitForSelector('dialog[open] datalist#dl-project_id option[label*="Apollo"]', { state: 'attached' });
  await page.locator('dialog[open]').getByRole('button', { name: 'Cancel' }).click();
});

test('table editor structure: add, edit and drop columns and constraints through the reviewed change flow', async () => {
  await go('tables/crew');
  await page.getByRole('tab', { name: 'Structure' }).click();
  const runReviewed = async () => {
    const dlg = page.locator('dialog[open]');
    await dlg.locator('textarea[aria-label="SQL"]').waitFor();
    await dlg.getByRole('button', { name: 'Run', exact: true }).click();
    await page.waitForSelector('dialog[open]', { state: 'detached' });
    await page.waitForLoadState('networkidle');
  };
  const column = async (name: string) =>
    (
      await s.ctx.db.query(
        `SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'crew' AND column_name = $1`,
        [name],
      )
    ).rows[0];

  await page.getByRole('button', { name: 'Add column' }).click();
  await fillDialog({ Name: 'level', Type: 'integer', Default: '1', 'Required (NOT NULL)': true }, 'Review SQL');
  await page.waitForSelector('dialog[open] textarea[aria-label="SQL"]');
  assert.match(
    await page.locator('dialog[open] textarea[aria-label="SQL"]').inputValue(),
    /ALTER TABLE public\."crew" ADD COLUMN "level" integer DEFAULT 1 NOT NULL;/,
  );
  await runReviewed();
  assert.deepEqual(await column('level'), { data_type: 'integer', is_nullable: 'NO', column_default: '1' });

  await page.getByRole('tab', { name: 'Structure' }).click();
  await page.getByRole('button', { name: 'Edit column level' }).click();
  await fillDialog({ Name: 'rank', 'Required (NOT NULL)': false }, 'Review SQL');
  await runReviewed();
  assert.equal(await column('level'), undefined);
  assert.equal((await column('rank')).is_nullable, 'YES');

  await page.getByRole('tab', { name: 'Structure' }).click();
  await page.getByRole('button', { name: 'Add constraint' }).click();
  await fillDialog({ Kind: 'unique', Columns: 'name' }, 'Review SQL');
  await runReviewed();
  await page.getByRole('tab', { name: 'Structure' }).click();
  await page.waitForSelector('td:has-text("UNIQUE (name)")');

  await page.getByRole('button', { name: 'Drop column rank' }).click();
  await runReviewed();
  assert.equal(await column('rank'), undefined);

  // The overview's recent activity shows the changes.
  await go('overview');
  await page.waitForSelector('#activity li:has-text("sql execute")');
});

test('table editor: create a table from the column grid, with RLS and an owner policy by default', async () => {
  await go('tables');
  await page.getByRole('button', { name: 'New table' }).click();
  const dlg = page.locator('dialog[open]');
  await dlg.locator('label', { hasText: 'Name' }).locator('input').fill('todos');
  await dlg.getByRole('button', { name: 'Add column', exact: true }).click();
  await dlg.getByLabel('Column 4 name').fill('title');
  await dlg.getByLabel('Required (not null): column 4').check();
  await dlg.getByRole('button', { name: 'Add column', exact: true }).click();
  await dlg.getByLabel('Column 5 name').fill('done');
  await dlg.getByLabel('Column 5 type').fill('boolean');
  await dlg.getByLabel('Column 5 default').fill('false');
  // A mistake is explained before anything runs.
  await dlg.getByLabel('Column 5 type').fill('boolean; drop');
  await dlg.locator('[role=alert]', { hasText: 'is not a type name' }).waitFor();
  await dlg.getByLabel('Column 5 type').fill('boolean');
  const sql = dlg.locator('pre.sql-preview');
  await sql.filter({ hasText: '"done" boolean DEFAULT false' }).waitFor();
  await sql.filter({ hasText: '"id" bigint GENERATED BY DEFAULT AS IDENTITY NOT NULL' }).waitFor();
  await sql.filter({ hasText: 'REFERENCES "auth"."users"("id") ON DELETE CASCADE' }).waitFor();
  await sql.filter({ hasText: 'ENABLE ROW LEVEL SECURITY' }).waitFor();
  // Grants for the Data API roles, so the app can reach the table (rows decided by RLS).
  await sql.filter({ hasText: 'GRANT SELECT, INSERT, UPDATE, DELETE ON public."todos" TO authenticated' }).waitFor();
  await dlg.getByLabel('API access').selectOption('public');
  await sql.filter({ hasText: 'GRANT SELECT ON public."todos" TO anon' }).waitFor();
  await dlg.getByLabel('API access').selectOption('authenticated');
  await shot('new-table');
  await dlg.getByRole('button', { name: 'Create table' }).click();
  await page.waitForSelector('h1:has-text("todos")');
  await page.getByRole('tab', { name: 'Policies' }).click();
  await page.waitForSelector('h3:has-text("owner access")');
  await page.getByRole('tab', { name: 'Structure' }).click();
  await page.waitForSelector('td:has-text("user_id")');
  await page.waitForSelector('td:has-text("title")');
  const g = await s.ctx.db.query(
    `SELECT has_table_privilege('authenticated', 'public.todos', 'INSERT') AS auth_insert,
            has_table_privilege('anon', 'public.todos', 'SELECT') AS anon_select`,
  );
  assert.deepEqual(g.rows[0], { auth_insert: true, anon_select: false });
});

test('table editor: other schemas open from the picker; platform schemas are read-only', async () => {
  await s.ctx.db.query(`
    CREATE SCHEMA IF NOT EXISTS crm;
    CREATE TABLE crm.leads (id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, company text);
    INSERT INTO crm.leads (company) VALUES ('Umbrella');
  `);
  await go('tables');
  await page.getByLabel('Schema', { exact: true }).selectOption('crm');
  await page.locator('.tx-list a', { hasText: 'leads' }).click();
  await page.waitForSelector('h1:text-is("leads")');
  await page.waitForSelector('.tw-eyebrow:has-text("crm")');
  await page.waitForSelector('td:has-text("Umbrella")');
  await page.getByRole('button', { name: 'Insert row' }).click();
  await fillDialog({ 'company ·': 'Wayne Enterprises' }, 'Insert');
  await page.waitForSelector('td:has-text("Wayne Enterprises")');
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM crm.leads`)).rows[0].n, 2);
  await shot('tables-other-schema');

  await page.getByLabel('Schema', { exact: true }).selectOption('auth');
  await page.locator('.tx-list a', { hasText: 'identities' }).click();
  await page.waitForSelector('.tw-eyebrow:has-text("read-only")');
  assert.equal(await page.getByRole('button', { name: 'Insert row' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'New table' }).count(), 0);
});

test('SQL editor: results, errors with line numbers, read-only mode', async () => {
  await go('sql');
  await page.fill('textarea.sql-editor', 'SELECT name, budget FROM public.projects WHERE budget > 5000 ORDER BY name;');
  await page.getByRole('button', { name: 'Run' }).click();
  await page.waitForSelector('.result td:has-text("Apollo")');
  await shot('sql-editor');

  await page.fill('textarea.sql-editor', 'SELECT 1;\nSELECT nope FROM public.projects;');
  await page.keyboard.press('Control+Enter');
  await page.waitForSelector('.callout.bad:has-text("line 2")');

  await page.locator('label.check', { hasText: 'Read-only' }).locator('input').check();
  await page.fill('textarea.sql-editor', 'DELETE FROM public.projects');
  await page.getByRole('button', { name: 'Run' }).click();
  await page.waitForSelector('.callout.bad:has-text("read-only")');
  await page.locator('label.check', { hasText: 'Read-only' }).locator('input').uncheck();

  // Tab indents (never replacing a selection); Escape then Tab leaves the editor (no keyboard trap).
  await page.fill('textarea.sql-editor', 'select 1');
  await page.focus('textarea.sql-editor');
  await page.keyboard.press('End');
  await page.keyboard.press('Tab');
  assert.equal(await page.inputValue('textarea.sql-editor'), 'select 1  ');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  assert.notEqual(await page.evaluate(() => document.activeElement?.className), 'sql-editor');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Shift+Tab');
  assert.notEqual(await page.evaluate(() => document.activeElement?.className), 'sql-editor');

  // "Explain" opens the plan page with this query.
  await page.fill('textarea.sql-editor', 'SELECT name FROM public.projects WHERE budget > 10;');
  await page.locator('#content').getByRole('link', { name: 'Explain' }).click();
  await page.waitForSelector('textarea[aria-label="Query to explain"]');
  assert.equal(
    await page.inputValue('textarea[aria-label="Query to explain"]'),
    'SELECT name FROM public.projects WHERE budget > 10',
  );
});

test('command palette: Enter runs the chosen command only, never the button that had focus', async () => {
  await go('sql');
  await page.fill('textarea.sql-editor', "INSERT INTO public.projects (name) VALUES ('via-palette')");
  await page.getByRole('button', { name: 'Run', exact: true }).focus();
  await page.keyboard.press('Control+k');
  await page.waitForSelector('dialog.cmdk[open]');
  await page.waitForTimeout(300);
  await page.keyboard.type('Overview');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => location.hash.startsWith('#/overview'));
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(1000);
  const n = (await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.projects WHERE name = 'via-palette'`)).rows[0]
    .n;
  assert.equal(n, 0, 'the SQL editor’s Run button was not activated');
});

test('authentication: create, ban and unban a user', async () => {
  // Search covers every user, not just the page shown.
  await s.ctx.db.query(
    `INSERT INTO auth.users (email) SELECT 'many' || g || '@search.example' FROM generate_series(1, 60) g`,
  );
  await go('auth');
  await page.fill('input[aria-label="Search users"]', 'many58@');
  await page.waitForSelector('a:has-text("many58@search.example")');
  await page.fill('input[aria-label="Search users"]', '');
  await s.ctx.db.query(`DELETE FROM auth.users WHERE email LIKE 'many%@search.example'`);
  await go('auth');
  await page.getByRole('button', { name: 'Create user' }).click();
  await fillDialog({ Email: 'studio.user@example.com', 'Password (optional': 'a studio passphrase' }, 'Create');
  await page.getByRole('link', { name: 'studio.user@example.com' }).click();
  await page.waitForSelector('h1:has-text("studio.user@example.com")');
  await page.getByRole('button', { name: 'Ban' }).click();
  await fillDialog({}, 'Ban');
  await page.waitForSelector('.badge:has-text("banned")');
  await shot('user');
  await page.getByRole('button', { name: 'Unban' }).click();
  await page.waitForSelector('.badge:has-text("active")');
  // The user's page shows the account's activity, newest first: created, banned, unbanned by an admin.
  const activity = page.locator('section[data-card="activity"]');
  await activity.locator('tr[data-action="user_unbanned"]').waitFor();
  assert.deepEqual(
    await activity.locator('tbody tr').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-action'))),
    ['user_unbanned', 'user_banned', 'user_signedup'],
  );

  // Authentication → Audit logs: every entry, filtered by action and searched.
  await go('auth/~audit');
  await page.locator('tr[data-action="user_banned"]').first().waitFor();
  await shot('auth-audit-logs');
  await page.getByLabel('Action').selectOption('user_banned');
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('tbody tr[data-action]')).every(
      (r) => r.getAttribute('data-action') === 'user_banned',
    ),
  );
  await page.locator('tbody tr', { hasText: 'studio.user@example.com' }).first().waitFor();
  await page.getByLabel('Action').selectOption('');
  await page.getByLabel('Search audit logs').fill('nobody-at-all@nowhere');
  await page.getByText('No entries match these filters.').waitFor();

  // A phone-only user.
  await go('auth');
  await page.getByRole('button', { name: 'Create user' }).click();
  await fillDialog({ 'Phone (with country code)': '+1 415 555 0199' }, 'Create');
  await page.waitForSelector('text=User created');
  await go('auth');
  await page.fill('input[aria-label="Search users"]', '+14155550199');
  const phoneUser = page.getByRole('link', { name: '+14155550199' });
  await phoneUser.waitFor({ timeout: 15_000 }).catch(async (e) => {
    await shot('phone-user-missing');
    throw e;
  });
  await phoneUser.click();
  await page.waitForSelector('h1:has-text("+14155550199")');
  await page.waitForSelector('li:has(.badge:has-text("phone"))');
  await page.waitForSelector('h2:has-text("Passkeys")');
  // Deleting goes back to the list (no request for the deleted user: the run fails on any 404).
  await page.locator('#content').getByRole('button', { name: 'Delete' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Delete' }).click();
  await page.waitForFunction(() => location.hash === '#/auth');
  await page.waitForLoadState('networkidle');
});

test('authentication: import users from a Supabase project, dry run first', async () => {
  const adminUrl = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS bauta_test_studio_supabase WITH (FORCE)');
  await admin.query('CREATE DATABASE bauta_test_studio_supabase');
  await admin.end();
  const u = new URL(adminUrl);
  u.pathname = '/bauta_test_studio_supabase';
  u.searchParams.set('sslmode', 'disable');
  const src = new pg.Client({ connectionString: u.toString() });
  await src.connect();
  await src.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY, role text, email text, encrypted_password text,
      email_confirmed_at timestamptz, raw_app_meta_data jsonb, raw_user_meta_data jsonb,
      created_at timestamptz, updated_at timestamptz, phone text, deleted_at timestamptz);
    INSERT INTO auth.users VALUES ('9a9a9a9a-0000-4000-8000-000000000001', 'authenticated', 'moved@example.com',
      crypt('moved-user-pw', gen_salt('bf', 4)), now(), '{}', '{"name":"Moved"}', now(), now(), NULL, NULL);
  `);
  await src.end();
  const allowed = s.ctx.cfg.webhooks.allowPrivateNetworks;
  s.ctx.cfg.webhooks.allowPrivateNetworks = true;
  try {
    await go('auth/~import');
    await page.getByLabel('Supabase connection string').fill(u.toString());
    await page.getByRole('button', { name: 'Dry run' }).click();
    await page.waitForSelector('[data-part=import-live] >> text=Dry run finished');
    await page.waitForSelector('[data-part=import-report] dt:text-is("Would be imported") + dd:text-is("1")');
    await shot('auth-import-dry-run');
    await page.getByLabel('Supabase connection string').fill(u.toString());
    await page.getByRole('button', { name: 'Import users' }).click();
    await page.waitForSelector('[data-part=import-report] dt:text-is("Imported") + dd:text-is("1")');
    assert.equal(await page.getByLabel('Supabase connection string').inputValue(), '');
    const { rows } = await s.ctx.db.query(
      `SELECT email FROM auth.users WHERE id = '9a9a9a9a-0000-4000-8000-000000000001'`,
    );
    assert.deepEqual(rows, [{ email: 'moved@example.com' }]);
    await go('auth');
    await go('auth/~import');
    await page.waitForSelector('[data-card=import-history] td:text-is("1 user")');
    await shot('auth-import');
  } finally {
    s.ctx.cfg.webhooks.allowPrivateNetworks = allowed;
  }
});

test('authentication: OAuth apps with a secret shown once, and a SAML provider for a domain', async () => {
  s.ctx.cfg.auth.oauthServer.enabled = true;
  try {
    await go('auth/~oauth-apps');
    await page.getByRole('button', { name: 'New OAuth app' }).click();
    await fillDialog({ Name: 'Notes app', 'Redirect URLs': 'https://notes.example/callback' }, 'Create app');
    const secretDialog = page.locator('dialog[open]', { hasText: 'Copy the client secret' });
    await secretDialog.locator('code', { hasText: 'bauta_cs_' }).waitFor();
    await shot('oauth-app-secret');
    await secretDialog.getByRole('button', { name: 'Done' }).click();
    await page.waitForSelector('td:text-is("Notes app")');
    await page.waitForSelector('th:text-is("Token endpoint")');
    await shot('oauth-apps');
    await page.getByRole('button', { name: 'Delete Notes app' }).click();
    await page.locator('dialog[open]').getByRole('button', { name: 'Delete app' }).click();
    await page.waitForSelector('text=No OAuth apps yet');
  } finally {
    s.ctx.cfg.auth.oauthServer.enabled = false;
  }
  await go('auth/~sso');
  await go('auth/~oauth-apps');
  await page.waitForSelector('text=The OAuth server is off');

  const dir = mkdtempSync(join(tmpdir(), 'bauta-e2e-saml-'));
  let pem = '';
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        join(dir, 'k'),
        '-out',
        join(dir, 'c'),
        '-days',
        '1',
        '-subj',
        '/CN=idp',
      ],
      { stdio: 'ignore' },
    );
    pem = readFileSync(join(dir, 'c'), 'utf8').replace(/-----[A-Z ]+-----|\s/g, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const xml = `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://idp.acme.example/saml"><md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"><md:KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>${pem}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor><md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.acme.example/sso"/></md:IDPSSODescriptor></md:EntityDescriptor>`;
  await go('auth/~sso');
  await page.waitForSelector('text=SAML sign-in is off');
  await page.waitForSelector('th:text-is("ACS (reply) URL")');
  await page.getByRole('button', { name: 'Add SAML provider' }).click();
  await fillDialog(
    { Name: 'Acme Okta', 'Or paste the metadata XML': xml, 'Email domains': 'acme.example' },
    'Add provider',
  );
  await page.waitForSelector('td code:text-is("https://idp.acme.example/saml")');
  await page.waitForSelector('td:text-is("acme.example")');
  await shot('sso');
  await page.getByRole('button', { name: 'Disable' }).click();
  await page.waitForSelector('.badge:text-is("disabled")');
  await page.getByRole('button', { name: 'Remove Acme Okta' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Remove provider' }).click();
  await page.waitForSelector('text=No identity providers yet');

  // The new hooks are listed on Sign-in security.
  await go('auth/~security');
  await page.waitForSelector('th:text-is("Password verification attempt")');
});

test('storage: create a bucket, upload into a folder, navigate, delete', async () => {
  await go('storage');
  await page.getByRole('button', { name: 'New bucket' }).click();
  await fillDialog({ Name: 'reports' }, 'Create');
  await page.getByRole('link', { name: 'Browse' }).click();
  await page.waitForSelector('h1:has-text("reports")');

  await page.getByRole('button', { name: 'New folder' }).click();
  await fillDialog({ 'Folder name': '2026' }, 'Open');
  await page.waitForSelector('.crumbs a:has-text("2026")');
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'q3.txt', mimeType: 'text/plain', buffer: Buffer.from('revenue up') });
  await page.waitForSelector('td:has-text("q3.txt")');

  // Back to the root: the folder is listed and opens (query-string routing).
  await page.locator('.crumbs a', { hasText: 'reports' }).click();
  await page.getByRole('link', { name: '2026' }).click();
  await page.waitForSelector('td:has-text("q3.txt")');
  await shot('storage');

  // Images get a preview rendered by the image service.
  const sharp = (await import('sharp')).default;
  const chart = await sharp({ create: { width: 1600, height: 900, channels: 3, background: '#0f766e' } })
    .png()
    .toBuffer();
  await page.locator('input[type=file]').setInputFiles({ name: 'chart.png', mimeType: 'image/png', buffer: chart });
  await page.waitForSelector('td:has-text("chart.png")');
  await page.getByRole('button', { name: 'Preview 2026/chart.png' }).click();
  const img = page.locator('dialog[open] img.preview');
  await img.waitFor();
  await page.waitForFunction(() => {
    const el = document.querySelector('dialog[open] img.preview') as HTMLImageElement | null;
    return !!el && el.complete && el.naturalWidth === 900;
  });
  await page.locator('dialog[open]').getByRole('button', { name: 'Close' }).click();

  await page.getByRole('button', { name: 'Delete 2026/q3.txt' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('button', { name: 'Delete 2026/chart.png' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Delete' }).click();
  await page.waitForSelector('text=This folder is empty');
});

test('storage: search, bulk actions, versions, signed URLs and a resumable upload', async () => {
  await go('storage');
  await page.getByRole('button', { name: 'New bucket' }).click();
  await fillDialog({ Name: 'library', 'Keep previous versions': true }, 'Create');
  await page.locator('.card', { hasText: 'library' }).getByRole('link', { name: 'Browse' }).click();
  await page.waitForSelector('h1:has-text("library")');
  await page.locator('input[type=file]').setInputFiles([
    { name: 'alpha.txt', mimeType: 'text/plain', buffer: Buffer.from('alpha v1') },
    { name: 'beta.txt', mimeType: 'text/plain', buffer: Buffer.from('beta') },
    { name: 'gamma.md', mimeType: 'text/markdown', buffer: Buffer.from('# gamma') },
  ]);
  await page.waitForSelector('td:has-text("gamma.md")');
  // Replace alpha: a version is kept.
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'alpha.txt', mimeType: 'text/plain', buffer: Buffer.from('alpha v2') });
  await page.waitForSelector('td:has-text("alpha.txt") small:has-text("v2")');
  // Locks follow versions (M6.9): the history shows a held version.
  await s.ctx.db.query(`UPDATE storage.object_versions SET legal_hold = true WHERE bucket_id = 'library'`);
  await page.getByRole('button', { name: 'History of alpha.txt' }).click();
  await page.waitForSelector('dialog[open] td:has-text("1")');
  await page.waitForSelector('dialog[open] .badge:has-text("legal hold")');
  await s.ctx.db.query(`UPDATE storage.object_versions SET legal_hold = false WHERE bucket_id = 'library'`);
  await page.locator('dialog[open]').getByRole('button', { name: 'Restore' }).click();
  await page.waitForSelector('td:has-text("alpha.txt") small:has-text("v3")');

  // A signed URL, tested in place.
  await page.getByRole('button', { name: 'Signed URL for beta.txt' }).click();
  await fillDialog({}, 'Create');
  const url = await page.locator('dialog[open] textarea').inputValue();
  assert.match(url, /\/storage\/v1\/object\/sign\/library\/beta\.txt\?token=/);
  assert.equal(await (await fetch(url)).text(), 'beta');
  await page.locator('dialog[open]').getByRole('button', { name: 'Close' }).click();

  // Search across folders.
  await page.getByRole('searchbox', { name: 'Search files' }).fill('mm');
  await page.keyboard.press('Enter');
  await page.waitForSelector('text=1 matching file');
  await page.getByRole('link', { name: 'Clear' }).click();
  await page.waitForSelector('td:has-text("beta.txt")');

  // Bulk delete.
  await page.getByRole('checkbox', { name: 'Select beta.txt' }).check();
  await page.getByRole('checkbox', { name: 'Select gamma.md' }).check();
  await page.waitForSelector('.bulk:has-text("2 selected")');
  await page.locator('.bulk').getByRole('button', { name: 'Delete' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Delete' }).click();
  await page.waitForFunction(() => !document.body.textContent?.includes('gamma.md'));

  // A large file goes through a resumable upload with progress.
  await page
    .locator('input[type=file]')
    .setInputFiles({ name: 'big.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(7 * 1024 * 1024, 7) });
  await page.waitForSelector('td:has-text("big.bin")', { timeout: 30_000 });
  const stored = (
    await s.ctx.db.query(`SELECT size FROM storage.objects WHERE bucket_id = 'library' AND name = 'big.bin'`)
  ).rows[0];
  assert.equal(Number(stored.size), 7 * 1024 * 1024);
  await shot('storage-browser');
});

test('storage administration: usage, logs, lifecycle, access debugger, S3 keys, presets, imports', async () => {
  await s.storageLog.flush();
  await go('storage/~usage');
  await page.waitForSelector('svg.chart .bar path');
  await page.waitForSelector('td a:has-text("library")');
  await shot('storage-usage');

  await go('storage/~logs');
  await page.waitForSelector('td code:has-text("upload")');

  await go('storage/~lifecycle');
  await page.getByRole('button', { name: 'New rule' }).click();
  await fillDialog(
    { Name: 'Clear temp', 'Only files under this folder': 'tmp/', 'After how many days': '7' },
    'Create',
  );
  await page.waitForSelector('td:has-text("Clear temp")');
  await page.getByRole('button', { name: 'Preview' }).click();
  await page.waitForSelector('dialog[open] >> text=0 files would be affected');
  await page.locator('dialog[open]').getByRole('button', { name: 'Close' }).click();

  await go('storage/~access');
  await page.getByRole('textbox', { name: 'File' }).fill('alpha.txt');
  await page.getByRole('button', { name: 'Explain' }).click();
  await page.waitForSelector('.callout:has-text("Denied")');
  await page.waitForSelector('td:has-text("objects_owner_all")');

  await go('storage/~s3');
  await page.getByRole('button', { name: 'New S3 key' }).click();
  await fillDialog({ 'What is it for?': 'e2e', 'Read-only': true }, 'Create');
  const secret = await page
    .locator('dialog[open] label', { hasText: 'Secret access key' })
    .locator('input')
    .inputValue();
  assert.ok(secret.length >= 30);
  await page.locator('dialog[open]').getByRole('button', { name: 'Close' }).click();
  await page.waitForSelector('td:has-text("read-only")');

  await go('storage/~presets');
  await page.getByRole('button', { name: 'New preset' }).click();
  await fillDialog({ Name: 'thumbnail', Width: '120', Height: '120' }, 'Save');
  await page.waitForSelector('td code:has-text("thumbnail")');

  await go('storage/~imports');
  await page.waitForSelector('text=No imports yet');
  await shot('storage-imports');
});

test('observability: health, logs with a request’s detail, dashboards, alerts, drains and usage', async () => {
  await s.telemetry.flush();
  await s.telemetry.flushRollups();
  await s.sampler.sample();
  await go('overview');
  await page.waitForSelector('.health-card:has-text("Project health")');

  await go('observability');
  await page.waitForSelector('h2:has-text("Health")');
  // A drawn bar (an all-zero chart has empty ones).
  await page.waitForSelector('svg.chart .bar path[d^="M"]');
  await page.waitForSelector('td a:has-text("admin")');
  // Charts (M4.3): a labelled y-axis with gridlines, stacked status classes with a legend,
  // latency lines named at their ends, the latency histogram, and a tooltip on keyboard focus.
  assert.ok((await page.locator('svg.chart').first().locator('.gridline').count()) >= 3);
  const statusChart = page.locator('figure:has(strong:text-is("Requests by status"))');
  await statusChart.locator('.chart-legend li', { hasText: '5xx' }).waitFor();
  assert.ok((await statusChart.locator('svg.stacked .seg').count()) > 0);
  const lat = page.locator('figure:has(strong:text-is("Latency (ms)"))');
  // Every line is named at its end (in whatever order the ends fall).
  assert.deepEqual((await lat.locator('.end-label').allTextContents()).sort(), ['p50', 'p95', 'p99']);
  assert.equal(await lat.locator('.chart-legend li').count(), 3);
  await page.locator('figure.histogram:has(strong:text-is("Latency distribution"))').waitFor();
  await lat.locator('g.point').last().focus();
  await page.locator('.chart-tip:not([hidden])', { hasText: 'p95' }).waitFor();
  await lat.getByRole('button', { name: 'Show table' }).click();
  await lat.locator('table th', { hasText: 'p99' }).waitFor();
  await shot('observability');

  await go('observability/~logs');
  await page.waitForSelector('td code:has-text("http")');
  await page.locator('tr.clickable').first().click();
  await page.waitForSelector('dialog[open] pre.json');
  await page.locator('dialog[open]').getByRole('button', { name: 'Close' }).click();
  await page.getByRole('combobox', { name: 'All services' }).selectOption('storage');
  await page.getByRole('button', { name: 'Filter' }).click();
  await page.waitForFunction(() => location.hash.includes('service=storage'));
  await page.waitForSelector('td:text-is("storage")');
  await shot('observability-logs');

  await go('observability/~api?service=admin');
  await page.waitForSelector('td code:has-text("GET /admin/v1/overview")');
  // Each dashboard links to its own logs, with the same time range.
  await go('observability/~api?service=storage&range=1h');
  await page.waitForSelector('[data-part="storage-report"] svg.chart[aria-label^="Bytes stored by bucket"]');
  await page.getByRole('link', { name: 'Go to logs' }).click();
  await page.waitForFunction(() => location.hash.startsWith('#/observability/~logs?service=storage&range=1h'));
  await page.waitForSelector('td:text-is("storage")');
  await go('observability/~auth?range=28d');
  await page.waitForSelector('a.button[aria-pressed="true"]:text-is("28d")');
  await page.getByRole('link', { name: 'Go to logs' }).click();
  await page.waitForFunction(() => location.hash === '#/observability/~logs?service=auth&range=28d');
  await page.waitForSelector('select[aria-label="All services"] option[value="auth"]:checked', { state: 'attached' });
  await go('observability/~database');
  await page.waitForSelector('h2:has-text("Advice")');
  await go('observability/~infrastructure');
  await page.waitForSelector('td .badge:has-text("up")');

  await go('observability/~alerts');
  await page.getByRole('button', { name: 'New channel' }).click();
  await fillDialog({ Name: 'ops-mail', Kind: 'email', 'E-mail addresses': 'ops@example.com' }, 'Create');
  await page.waitForSelector('td:has-text("ops-mail")');
  await page.getByRole('button', { name: 'New rule' }).click();
  await fillDialog(
    { Name: 'Disk almost full', Measure: 'disk_free_percent', 'Alert when it crosses': '10', 'Send to': 'ops-mail' },
    'Create',
  );
  await page.waitForSelector('td:has-text("Disk almost full")');
  await page.getByRole('button', { name: 'Check now' }).click();
  await page.waitForSelector('text=opened');
  await shot('observability-alerts');

  await go('observability/~drains');
  await page.waitForSelector('text=No drains');
  await go('observability/~usage');
  await page.waitForSelector('.stat:has-text("Requests")');
});

test('database: diagram, objects, a reviewed change, explain, connections, migrations', async () => {
  await go('database');
  await page.waitForSelector('svg.erd .erd-table');
  await page.waitForSelector('td a:has-text("public.projects")');
  await page.locator('td a:has-text("public.projects")').first().click();
  await page.waitForSelector('.table-detail h2:has-text("public.projects")');
  await shot('database-schema');

  // A new index, reviewed: SQL shown, risk checked, then run.
  await go('database/~indexes');
  await page.getByRole('button', { name: 'New index' }).click();
  await fillDialog({ Columns: 'name' }, 'Review SQL');
  const review = page.locator('dialog[open]');
  await review.locator('textarea').waitFor();
  assert.match(await review.locator('textarea').inputValue(), /CREATE INDEX CONCURRENTLY IF NOT EXISTS/);
  await review.getByRole('button', { name: 'Preview live' }).click();
  await review.locator('.risk-report .badge').waitFor();
  await review.getByRole('button', { name: 'Cancel' }).click();

  await go('database/~extensions');
  await page.waitForSelector('td strong:has-text("plpgsql")');
  await go('database/~storage');
  await page.waitForSelector('.stat:has-text("Database")');
  await go('database/~connections');
  await page.waitForSelector('.stat:has-text("Connections")');

  await go('database/~explain?query=select%20*%20from%20projects');
  await page.getByRole('button', { name: 'Explain', exact: true }).click();
  await page.waitForSelector('ul.plan-tree .plan-node');
  await shot('database-explain');
  // As an API role (M6.6): the role is shown with the plan; a user id is asked only for authenticated.
  assert.equal(await page.getByLabel('User id (sub)').isVisible(), false);
  await page.getByLabel('Plan as').selectOption('authenticated');
  assert.equal(await page.getByLabel('User id (sub)').isVisible(), true);
  await page.getByLabel('Plan as').selectOption('anon');
  await page.getByLabel('Query to explain').fill('select 1 as one');
  await page.getByRole('button', { name: 'Explain', exact: true }).click();
  await page.waitForSelector('p:has-text("Planned as anon")');

  await go('database/~migrations');
  await page.waitForSelector('td:has-text("0017_database_tools.sql")');

  // The SQL editor warns before a destructive statement and offers downloads.
  await go('sql');
  await page.getByLabel('Read-only (one statement)').uncheck();
  await page.locator('textarea.sql-editor').fill('delete from projects');
  await page.getByRole('button', { name: 'Run' }).click();
  await page.waitForSelector('dialog[open] li:has-text("without WHERE")');
  await page.locator('dialog[open]').getByRole('button', { name: 'Cancel' }).click();
  await page.locator('textarea.sql-editor').fill('select 1 as one');
  await page.getByRole('button', { name: 'Run' }).click();
  const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'CSV' }).click()]);
  assert.equal(file.suggestedFilename(), 'results.csv');
});

test('SQL workspace: tabs, autocomplete, save and share, history search, chart', async () => {
  await go('sql');
  // Autocomplete from the real schema: a table, then its columns after "alias.".
  const editor = page.locator('textarea.sql-editor');
  await editor.fill('');
  await editor.pressSequentially('select * from proj');
  await page.waitForSelector('ul.suggest li:has-text("projects")');
  await page.keyboard.press('Enter');
  assert.equal(await editor.inputValue(), 'select * from projects');
  await editor.fill('select p. from projects p');
  await editor.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(9, 9));
  await page.keyboard.press('Control+Space');
  await page.waitForSelector('ul.suggest li:has-text("budget")');
  await page.keyboard.press('Escape');

  // A second tab, saved and shared.
  await page.getByRole('button', { name: 'New tab' }).click();
  await editor.fill('select name, budget from public.projects order by name');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await fillDialog({ Name: 'Budgets', Folder: 'Reports', Tags: 'finance', 'Share with the team': true }, 'Save');
  await page.waitForSelector('.saved-list button:has-text("Budgets")');
  await page.waitForSelector('[role=tab]:has-text("★ Budgets")');
  assert.equal(await page.locator('[role=tab]').count(), 2);

  // Run it and chart the result.
  await page.getByRole('button', { name: 'Run' }).click();
  await page.waitForSelector('.result td:has-text("Apollo")');
  await page.getByRole('button', { name: 'Chart' }).click();
  await page.waitForSelector('.result-chart svg.chart');
  await shot('sql-workspace');

  // History search.
  await page.getByRole('button', { name: 'History' }).click();
  await page.locator('dialog[open] input[type=search]').fill('budget');
  await page.waitForSelector('dialog[open] li code:has-text("select name, budget")');
  await page.locator('dialog[open]').getByRole('button', { name: 'Close', exact: true }).last().click();

  // A link to the saved query opens it.
  const id = await page.evaluate(() => JSON.parse(localStorage.getItem('bauta.studio.sql.tabs')!).tabs[1].snippetId);
  await page.evaluate(() => localStorage.removeItem('bauta.studio.sql.tabs'));
  await go(`sql?snippet=${id}`);
  await page.waitForSelector('[role=tab][aria-selected=true]:has-text("Budgets")');
  assert.match(await editor.inputValue(), /select name, budget/);
});

test('connect page, getting started checklist and infrastructure, database advisor', async () => {
  // The Connect centre (M4.C4): five ways to connect, eight steps, Files / Env / Commands.
  await go('connect');
  await page.waitForSelector('pre.code:has-text("NEXT_PUBLIC_BAUTA_URL")');
  assert.equal(await page.locator('.connect-steps > li').count(), 8);
  await page.locator('[data-file=".env.local"]').waitFor();
  // The integration centre: five tabs, full width (no workspace menu), MCP one of them.
  assert.deepEqual(await page.$$eval('.connect-kinds a.connect-kind strong', (ss) => ss.map((x) => x.textContent)), [
    'Framework',
    'Server',
    'Direct',
    'ORM',
    'MCP',
  ]);
  assert.equal(await page.locator('#context a.ctx-link').count(), 0);
  await page.locator('.connect-kinds a[data-kind="server"]').click();
  await page.waitForFunction(() => location.hash === '#/connect?method=server');
  await page.locator('.connect-steps a.chip', { hasText: 'Python' }).first().click();
  await page.getByRole('tab', { name: 'Commands' }).click();
  await page.waitForSelector('pre.code:has-text("git+https://github.com/ICOFCUCAM/Bauta#subdirectory=clients/python")');
  // Package managers: pnpm adds the packed client; the build-from-clone steps stay npm.
  await go('connect?method=framework&target=react&pm=pnpm');
  await page.getByRole('tab', { name: 'Commands' }).click();
  await page.waitForSelector('pre.code:has-text("pnpm add ./bauta-client-")');
  // Checking the connection from the browser: the project accepts the public key.
  await page.getByRole('button', { name: 'Test the connection' }).click();
  await page.locator('[data-verify="ok"]').waitFor();
  // Highlighted, and never a Supabase package except Refine, which says so.
  assert.ok(await page.locator('pre.hl .tok-k').count());
  await go('connect?target=refine');
  await page.locator('[data-part="target-note"]', { hasText: 'not a BautaBase SDK' }).waitFor();
  await go('connect?method=direct');
  await page.waitForSelector('pre.code:has-text("[YOUR-PASSWORD]")');
  await go('mcp');
  await page.locator('.rail a.active[data-module="connect"]').waitFor();
  await page.waitForSelector('pre.code:has-text("Only the anon (public) key goes into client code")');
  await go('connect');
  await shot('connect');

  await go('overview');
  await page.waitForSelector('nav.quick-actions a:has-text("Connect an app")');
  await page.waitForSelector('h2:has-text("Infrastructure")');
  await page.waitForSelector('.stat:has-text("Database connections")');

  await go('database/~advisor');
  await page.waitForSelector('.stat:has-text("Warnings")');
  await page.waitForSelector('li.finding');
  await shot('database-advisor');
});

test('command centre: capacity forecasts, the topology map, overview traffic and parts', async () => {
  // Two days of disk history falling 1 GB a day from 10 GB free: about 10 days left.
  await s.ctx.db.query(
    `INSERT INTO bauta.metric_points (at, node, name, labels, value)
     SELECT now() - make_interval(hours => h), 'e2e-node', 'disk_free_bytes', '{"dir":"storage"}', 10e9 + (1e9 / 24) * h
       FROM generate_series(0, 47) h`,
  );
  await s.telemetry.flush();
  await s.telemetry.flushRollups();
  await s.sampler.sample();

  await go('capacity');
  const disk = page.locator('.capacity-list .card', { hasText: 'Free disk (storage) on e2e-node' });
  await disk.getByText(/reaches Disk full in about 1\d days/).waitFor();
  await disk.getByText('Attention').waitFor();
  await disk.getByRole('button', { name: 'Show table' }).click();
  await disk.locator('td', { hasText: '(forecast)' }).waitFor();
  await page
    .locator('.capacity-list .card', { hasText: 'Users' })
    .getByText('Needs at least 24 hours of history')
    .waitFor();
  await disk.getByRole('button', { name: 'Hide table' }).click();
  await shot('capacity');

  await go('topology');
  await page.waitForSelector('h1:has-text("Infrastructure topology")');
  await page
    .locator('.topo-col', { hasText: 'Services' })
    .locator('.topo-node', { hasText: 'Edge Functions' })
    .getByText('Idle')
    .waitFor();
  await page.locator('.topo-col', { hasText: 'Recovery' }).getByText('Scheduled backups are off').waitFor();
  // The lines are drawn between the cards once they are laid out.
  await page.waitForFunction(() => document.querySelectorAll('.topo-links path').length > 5);
  await shot('topology');
  // M4.5: a busy link carries its rate; the external services sit beside the map.
  await page.locator('.topo-links text.rate').first().waitFor({ state: 'attached' });
  await page.locator('[data-layer="external"] .topo-node[data-node="smtp"]').getByText('Off').waitFor();
  // Selecting a part opens the inspector with its metrics and 24-hour trend, not another page.
  await page.locator('.topo-node[data-node="gateway"]').click();
  const insp = page.locator('dialog.topo-inspector[open]');
  await insp.locator('h2', { hasText: 'API gateway' }).waitFor();
  await insp.locator('dt', { hasText: 'Requests' }).first().waitFor();
  await insp.locator('figure.chart-card svg.chart.trend').waitFor();
  await insp.getByRole('link', { name: 'Open API gateway' }).waitFor();
  await page.keyboard.press('Escape');
  await insp.waitFor({ state: 'detached' });
  assert.ok(page.url().endsWith('#/topology'), page.url());
  // Arrow keys move between parts: right from the gateway lands in the services column.
  await page.locator('.topo-node[data-node="gateway"]').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(
    await page.evaluate(() => document.activeElement?.closest('[data-layer]')?.getAttribute('data-layer')),
    '1',
  );
  await page.keyboard.press('ArrowDown');
  assert.equal(
    await page.evaluate(() => document.activeElement?.closest('[data-layer]')?.getAttribute('data-layer')),
    '1',
  );
  // The layer filter shows one layer and keeps it in the address.
  await page.getByRole('combobox', { name: 'Show layer' }).selectOption('external');
  await page.waitForFunction(() => location.hash === '#/topology?layer=external');
  assert.equal(await page.locator('.topo-map').count(), 0);
  await page.locator('[data-layer="external"]:not([hidden])').waitFor();
  await page.getByRole('combobox', { name: 'Show layer' }).selectOption('all');

  await page.locator('.rail a[data-module="overview"]').click();
  const centre = page.locator('.command-centre');
  // Five zones (M4.C5), health first, with the project's identity and what developers changed.
  await page.locator('[data-zone="operational-status"]').waitFor();
  assert.deepEqual(await page.$$eval('.zone .zone-title', (hs) => hs.map((x) => x.textContent)), [
    'Service health',
    'Needs attention',
    'Project',
    'Developer activity',
    'Operational status',
  ]);
  await page.locator('.identity dd code', { hasText: base }).waitFor();
  await page.locator('[data-dev="migrations"]').waitFor();
  // Each service in one tile, from /admin/v1/observability/kpis (M4.4).
  const tiles = page.locator('.service-tiles');
  await tiles.waitFor();
  for (const t of [
    'Edge Functions',
    'Realtime connections',
    'Webhook deliveries',
    'Workflow runs',
    'Sign-ins',
    'Database cache hit',
  ])
    await tiles.getByText(t).first().waitFor();
  await centre.getByText('Requests (24 h)').waitFor();
  await centre.locator('.command-strip .topo-node', { hasText: 'PostgreSQL (primary)' }).getByText('Healthy').waitFor();
  await centre.getByText(/Free disk \(storage\) on e2e-node/).waitFor();
  await shot('command-centre');
});

test('deployments: the history, the deployer instructions, the Overview list and the environment selector', async () => {
  // A deployer reports one; the server's own start is already there.
  const r = await fetch(`${base}/admin/v1/deployments`, {
    method: 'POST',
    headers: { apikey: serviceKey, 'content-type': 'application/json' },
    body: JSON.stringify({ version: '9.9.9-e2e', status: 'failed', detail: { build: 'e2e-build-7' } }),
  });
  assert.equal(r.status, 201);
  await page.locator('.rail a[data-module="infrastructure"]').click();
  await page.locator('#context a[data-nav="deployments"]').click();
  await page.waitForSelector('h1:has-text("Deployments")');
  const row = page.locator('tr', { hasText: '9.9.9-e2e' });
  await row.getByText('✗ Failed').waitFor();
  await row.getByText('Deployer').waitFor();
  await row.locator('summary').click();
  await row.locator('pre.code', { hasText: 'e2e-build-7' }).waitFor();
  await page.locator('tr', { hasText: 'Server start' }).first().waitFor();
  await page.locator('pre.code', { hasText: '/admin/v1/deployments' }).waitFor();
  await shot('deployments');

  await go('overview');
  await page.locator('[data-dev="deployments"]').getByText('9.9.9-e2e').waitFor();

  // A linked project labelled "staging" turns the environment chip into a selector.
  const p = await s.ctx.db.query(
    `INSERT INTO bauta.org_projects (name, url, client_id, secret_hash, redirect_uri, created_by, environment)
     VALUES ('Shop staging', 'https://staging.example.com', 'e2e-env', 'x', 'https://staging.example.com/cb', 'e2e', 'staging')
     RETURNING id`,
  );
  await page.reload();
  const sel = page.getByRole('combobox', { name: 'Environment' });
  await sel.waitFor();
  assert.deepEqual(await sel.locator('option').allTextContents(), ['development', 'staging · Shop staging']);
  await s.ctx.db.query(`DELETE FROM bauta.org_projects WHERE id = $1`, [p.rows[0].id]);
});

test('privileged access: the protection policy, and a break-glass that starts, shows and ends', async () => {
  await go('privileged');
  await page.getByText('Protection needs at least two').waitFor();
  await page.getByRole('button', { name: 'Break the glass' }).click();
  await fillDialog(
    { 'What is the emergency': 'Studio end-to-end check', 'Minutes (up to 60)': '5' },
    'Break the glass',
  );
  const row = page
    .locator('section', { hasText: 'In force (1)' })
    .locator('tr', { hasText: 'Break-glass for 5 minutes' });
  await row.getByText('active').waitFor();
  await shot('privileged-access');
  await row.getByRole('button', { name: 'End now' }).click();
  await page.locator('section', { hasText: 'History' }).getByText('ended').waitFor();
});

test('index advisor: a query on a large table gets a measured index suggestion', async () => {
  await s.ctx.db.query(`
    CREATE TABLE public.readings (id bigserial PRIMARY KEY, sensor int NOT NULL, at timestamptz NOT NULL);
    INSERT INTO public.readings (sensor, at) SELECT g % 300, now() - g * interval '1 second' FROM generate_series(1, 40000) g;
    ANALYZE public.readings;`);
  await go('advisors/~indexes');
  await page.getByLabel('Query to analyse').fill('SELECT * FROM public.readings WHERE sensor = 12');
  await page.getByRole('button', { name: 'Analyse', exact: true }).click();
  const card = page.locator('.index-suggestion', { hasText: 'public.readings' });
  await card.getByText('lower planner cost').waitFor();
  await card.getByText('CREATE INDEX CONCURRENTLY IF NOT EXISTS "readings_sensor_idx"').waitFor();
  await shot('index-advisor');
  await s.ctx.db.query('DROP TABLE public.readings');
});

test('behavioural baselines: a route’s norm and a burst that leaves it', async () => {
  await s.ctx.db.query(`
    INSERT INTO bauta.request_stats (minute, service, route, method, status_class, count, bytes_in, bytes_out, duration_sum, buckets)
    SELECT date_trunc('minute', now()) - g * interval '1 minute', 'api', '/rest/v1/e2e_burst', 'GET', 2,
           CASE WHEN g <= 5 THEN 300 ELSE 10 END, 0, 0, 50, '{}'
      FROM generate_series(1, 2 * 24 * 60) g;`);
  await go('baselines');
  const row = page.locator('tr', { hasText: 'GET /rest/v1/e2e_burst' }).first();
  await row.getByText('Unusual').waitFor();
  await row.getByText(/requests in 15 minutes \(usually \d+\)/).waitFor();
  await shot('baselines');
  await s.ctx.db.query(`DELETE FROM bauta.request_stats WHERE route = '/rest/v1/e2e_burst'`);
});

test('custom roles: built from permissions, then offered when inviting', async () => {
  await go('access');
  await page.locator('.custom-roles').getByRole('button', { name: 'New role' }).click();
  await fillDialog({ Name: 'support', 'users:read —': true, 'logs:read —': true }, 'Create role');
  const row = page.locator('.custom-roles tr', { hasText: 'support' });
  await row.getByText('users:read').waitFor();
  await row.getByText('logs:read').waitFor();
  await shot('custom-roles');
  await page.getByRole('button', { name: 'Invite member' }).click();
  await page
    .locator('dialog[open] select')
    .first()
    .locator('option', { hasText: 'support' })
    .waitFor({ state: 'attached' });
  await page.locator('dialog[open]').getByRole('button', { name: 'Cancel' }).click();
  await s.ctx.db.query(`DELETE FROM bauta.custom_roles WHERE name = 'support'`);
});

test('organisation: add a project, get its sign-on settings once, and the approval page', async () => {
  await go('organisation');
  await page.getByRole('button', { name: 'Add project' }).click();
  await fillDialog({ Name: 'Shop', 'Its address': 'https://shop.example.com' }, 'Add project');
  const settings = page.locator('dialog[open] pre.org-settings');
  await settings.getByText('ADMIN_SSO_ISSUER=').waitFor();
  await settings.getByText(/ADMIN_SSO_SECRET=bauta_orgsec_/).waitFor();
  await shot('organisation-settings');
  await page.locator('dialog[open]').getByRole('button', { name: 'Done' }).click();
  await page.locator('tr', { hasText: 'shop.example.com' }).getByText('Every active member').waitFor();
  await shot('organisation');
  // The approval page needs a member's own account, not the service key.
  await go('org-signin?request=00000000-0000-0000-0000-000000000000');
  await page.getByText('Sign in with your own member account').waitFor();
  await s.ctx.db.query('DELETE FROM bauta.org_projects');
});

test('API explorer: send a request as the public and with full access', async () => {
  await s.ctx.db.query(`CREATE TABLE IF NOT EXISTS public.explorer_notes (id serial PRIMARY KEY, body text);
    INSERT INTO public.explorer_notes (body) VALUES ('hello');
    ALTER TABLE public.explorer_notes ENABLE ROW LEVEL SECURITY;
    GRANT SELECT ON public.explorer_notes TO anon;`);
  await s.ctx.schema.load();
  await go('api/~explorer');
  await page
    .getByRole('button', { name: /GET\s*Read rows/ })
    .first()
    .waitFor();
  await page.getByLabel('Path').fill('/rest/v1/explorer_notes?select=*');
  await page.getByRole('button', { name: 'Send' }).click();
  // Row level security is on with no policy: the public sees nothing.
  await page.locator('.explorer-status').getByText('200').waitFor();
  await page.locator('.explorer-body').getByText('[]').waitFor();
  await page.getByLabel('Send as').selectOption('studio');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.locator('.explorer-body').getByText('hello').waitFor();
  await shot('api-explorer');
  await s.ctx.db.query('DROP TABLE public.explorer_notes');
});

test('workflows: create one, run it, and see each step of the run', async () => {
  await s.ctx.db.query(`CREATE TABLE IF NOT EXISTS public.wf_log (id serial PRIMARY KEY, payload jsonb)`);
  await go('workflows');
  await page.getByRole('button', { name: 'New workflow' }).click();
  await fillDialog(
    {
      Name: 'log-it',
      'Steps (JSON)': JSON.stringify([
        {
          name: 'save',
          type: 'sql',
          query: "INSERT INTO public.wf_log (payload) VALUES ($1::jsonb -> 'input') RETURNING id",
        },
        { name: 'check', type: 'sql', query: 'SELECT count(*) FROM public.wf_log' },
      ]),
    },
    'Create workflow',
  );
  await page.locator('.pipeline').getByText('Run by hand or through the API').waitFor();
  await page.getByRole('button', { name: 'Run' }).first().click();
  await fillDialog({ 'Input (JSON)': '{"order": 7}' }, 'Run');
  await s.workflows.tick();
  for (let i = 0; i < 20; i++) {
    const { rows } = await s.ctx.db.query(`SELECT status FROM bauta.workflow_runs`);
    if (rows[0]?.status === 'succeeded') break;
    await s.workflows.tick();
    await page.waitForTimeout(200);
  }
  await go('workflows/log-it');
  await page.locator('tbody .badge', { hasText: 'succeeded' }).first().waitFor();
  await page.locator('tbody tr.clickable').first().click();
  await page.locator('.run-step pre').first().getByText('"row_count": 1').waitFor();
  await shot('workflow');
  await s.ctx.db.query('DELETE FROM bauta.workflows; DROP TABLE public.wf_log');
});

test('navigation: module rail and contextual sidebars, every entry renders, old addresses still work, the command menu reaches new pages', async () => {
  await go('overview');
  // The navigation: five groups, one link per workspace.
  const areas = await page.$$eval('.rail .rail-group', (gs) =>
    gs.map((g) => g.querySelector('.rail-area')?.textContent),
  );
  assert.deepEqual(areas, ['Project', 'Build', 'Develop', 'Observe', 'Platform']);
  const modules = await page.$$eval('.rail a.rail-link', (as) =>
    as.map((a) => ({ id: a.getAttribute('data-module') ?? '', href: a.getAttribute('href') ?? '' })),
  );
  for (const id of ['overview', 'connect', 'database', 'auth', 'storage', 'log-explorer', 'security', 'settings'])
    assert.ok(
      modules.some((m) => m.id === id),
      id,
    );
  const seen = new Set<string>();
  for (const mod of modules) {
    await go(mod.href.slice(2));
    await page
      .locator(`.rail a.active[data-module="${mod.id}"]`)
      .waitFor({ timeout: 15_000 })
      .catch((e: Error) => {
        throw new Error(`${mod.id}: the rail entry did not become active (${mod.href}): ${e.message.split('\n')[0]}`);
      });
    // Every entry of the module's own sidebar opens its page, without an error, with the rail
    // and the entry both marked (M4.C2).
    const entries = await page.$$eval('#context a.ctx-link', (as) => as.map((a) => a.getAttribute('href') ?? ''));
    for (const href of entries.length ? entries : [mod.href]) {
      if (seen.has(href)) continue;
      seen.add(href);
      if (href !== mod.href || entries.length) await go(href.slice(2));
      if (await page.locator('.error-card').count())
        assert.fail(`${href}: ${await page.locator('.error-card').first().innerText()}`);
      await page.locator(`.rail a.active[data-module="${mod.id}"]`).waitFor({ timeout: 5_000 });
      if (entries.length) await page.locator(`#context a.ctx-link.active[href="${href}"]`).waitFor({ timeout: 5_000 });
      // The breadcrumb names the module.
      assert.match(await page.locator('#crumbs').innerText(), new RegExp(mod.id === 'overview' ? 'Overview' : '.'));
    }
  }
  assert.ok(seen.size > 80, `only ${seen.size} entries`);
  // Inside a module the sidebar stays as it is (not redrawn): an open group's state survives.
  await go('auth');
  const before = await page.evaluate(() => {
    const el = document.querySelector('#context .context-scroll');
    (el as HTMLElement & { _probe?: number })._probe = 1;
    return !!el;
  });
  assert.ok(before);
  await page.locator('#context a.ctx-link', { hasText: 'Password policies' }).click();
  await page.waitForFunction(() => location.hash === '#/auth/~settings?s=auth.protection');
  assert.equal(
    await page.evaluate(
      () => (document.querySelector('#context .context-scroll') as HTMLElement & { _probe?: number })?._probe,
    ),
    1,
  );
  // The breadcrumb says where you are (area / module); the menu marks the page. The page's name
  // is in the window title, which follows the hashchange event: wait for it.
  await page.waitForFunction(() => /^Password policies · /.test(document.title));
  assert.equal((await page.locator('#crumbs').innerText()).replace(/\s+/g, ' ').trim(), 'Build / Authentication');
  await page.locator('#context a.ctx-link.active', { hasText: 'Password policies' }).waitFor();
  assert.equal(await page.locator('.rail a.active').getAttribute('data-module'), 'auth');
  // Moving between the pages of Security keeps the module and marks each page in turn.
  for (const [hash, label] of [
    ['security', 'Overview'],
    ['security/~rules', 'Rules'],
    ['security/~incidents', 'Incidents'],
  ]) {
    await go(hash);
    await page.locator('#context a.ctx-link.active', { hasText: label }).waitFor();
    assert.equal(await page.locator('.rail a.active').getAttribute('data-module'), 'security');
    assert.equal((await page.locator('#crumbs').innerText()).replace(/\s+/g, ' ').trim(), 'Platform / Security');
  }
  await go('auth');
  // Each module's header names what it manages, from the database's own counts.
  // (A reload, so the figures are fetched now and not up to 15 seconds ago.)
  await page.reload();
  const users = (await s.ctx.db.query('SELECT count(*)::int AS n FROM auth.users')).rows[0].n as number;
  await page.locator('[data-facts="auth"]', { hasText: `${users.toLocaleString()} user` }).waitFor();
  await page.goto(`${base}/studio/#/storage`);
  await page.reload();
  const buckets = (await s.ctx.db.query('SELECT count(*)::int AS n FROM storage.buckets')).rows[0].n as number;
  await page.locator('[data-facts="storage"]', { hasText: `${buckets.toLocaleString()} bucket` }).waitFor();
  // Client libraries: every SDK with its install line and this project's address (M4.C3).
  await page.click('.rail a[data-module=api]');
  await page.click('#context a[href="#/api/~libraries"]');
  await page.locator('h1', { hasText: 'Client libraries' }).waitFor();
  assert.equal(await page.locator('[data-library]').count(), 6);
  await page.locator('[data-library="python"] pre', { hasText: 'git+https://github.com/ICOFCUCAM/Bauta' }).waitFor();
  await page.locator('[data-library="js"] pre', { hasText: `BAUTA_URL=${base}` }).waitFor();
  assert.equal(await page.locator('[data-library] pre', { hasText: 'supabase' }).count(), 0);
  await shot('client-libraries');
  // A page's own tab bar that the sidebar fully covers is hidden while the sidebar shows, and
  // comes back when the sidebar is hidden (M4.C3).
  await go('auth');
  const authTabs = page.locator('#content nav.tabs[aria-label="Authentication"]');
  await page.waitForFunction(() => document.querySelector('#content nav.tabs')?.classList.contains('covered'));
  assert.equal(await authTabs.isVisible(), false);
  await page.getByRole('button', { name: 'Hide the module menu' }).click();
  await authTabs.waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Hide the module menu' }).click();
  await authTabs.waitFor({ state: 'hidden' });
  // The Database workspace's menu has every tab of the Database page, so its tab bar folds away
  // too, on Migrations as on every other tab; hiding the menu brings it back.
  await go('migrations');
  const dbTabs = page.locator('#content nav.tabs[aria-label="Database sections"]');
  await dbTabs.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Hide the module menu' }).click();
  await dbTabs.waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Hide the module menu' }).click();
  await dbTabs.waitFor({ state: 'hidden' });
  // The new pages show real data.
  await go('health');
  await page.locator('h1', { hasText: 'System health' }).waitFor();
  await page.locator('.stat-label', { hasText: 'Health score' }).waitFor();
  await go('cli');
  await page.locator('code', { hasText: 'bauta migration up [--dry-run]' }).waitFor();
  await page.locator('code', { hasText: `bauta login ${base}` }).waitFor();
  await go('usage');
  await page.locator('h1', { hasText: 'Usage' }).waitFor();
  // Usage left Observability's tabs, but its old address still opens it.
  await go('observability/~usage');
  await page.getByText('What the project used this month').waitFor();
  await go('migrations');
  await page.locator('.rail a.active[data-module="database"]').waitFor();
  // Old addresses are unchanged.
  await go('backups');
  await page.waitForFunction(() => location.hash === '#/backups');
  await page.locator('.rail a.active[data-module="database"]').waitFor();
  await shot('navigation');
  // The command menu: an action for a new page, and its deep link.
  await page.keyboard.press('Control+k');
  await page.waitForSelector('dialog.cmdk[open]');
  await page.waitForTimeout(300);
  await page.keyboard.type('Try an API');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => location.hash === '#/api/~explorer');
  // API docs → Try it fills in the request.
  await go('api/~docs?t=table:projects&lang=js');
  await page.locator('h2 a', { hasText: 'Try it' }).click();
  await page.waitForFunction(() => location.hash.startsWith('#/api/~explorer?method=GET'));
  await page.waitForFunction(() =>
    (document.querySelector('input[aria-label="Path"]') as HTMLInputElement | null)?.value.startsWith(
      '/rest/v1/projects',
    ),
  );
  // New workflow from the menu opens its form.
  await go('workflows?new=true');
  await page.locator('dialog[open]').getByText('New workflow').waitFor();
  await page.keyboard.press('Escape');
});

test('galleries: SQL templates and quickstarts, function starters, connect targets and MCP clients', async () => {
  // A quickstart opens in a new tab and runs.
  await go('sql');
  await page.getByRole('button', { name: 'Templates & quickstarts' }).click();
  const gallery = page.locator('dialog[open]');
  await gallery.getByRole('tab', { name: 'Quickstarts' }).click();
  await gallery.locator('.template-card', { hasText: 'Colors' }).click();
  await gallery.locator('pre.code-preview:has-text("create table public.colors")').waitFor();
  await shot('sql-templates');
  await gallery.getByRole('button', { name: 'Open in a new tab' }).click();
  const editor = page.locator('textarea.sql-editor');
  assert.match(await editor.inputValue(), /create table public\.colors/);
  await page.getByRole('button', { name: /^Run/ }).first().click();
  // The quickstart grants the table to the API roles, which the editor asks to confirm.
  const confirmGrant = page.locator('dialog[open]').getByRole('button', { name: 'Run anyway' });
  await confirmGrant.waitFor();
  assert.match((await page.locator('dialog[open]').textContent()) ?? '', /Grants privileges to API roles/);
  await confirmGrant.click();
  for (let i = 0; i < 50; i++) {
    const r = await s.ctx.db.query(`SELECT to_regclass('public.colors') IS NOT NULL AS ok`);
    if (r.rows[0].ok) break;
    await page.waitForTimeout(100);
  }
  const colors = await s.ctx.db.query(
    `SELECT count(*)::int AS n, max(red) FILTER (WHERE name = 'red') AS red FROM public.colors`,
  );
  assert.deepEqual(colors.rows[0], { n: 20, red: 255 });

  // Search narrows the gallery; #/sql?templates=Performance opens it on a group.
  await go('sql?templates=Performance');
  await page.locator('dialog[open] .template-card', { hasText: 'Slowest execution time' }).waitFor();
  assert.equal(await page.locator('dialog[open] .template-card', { hasText: 'Todo list' }).count(), 0);
  await page.keyboard.press('Escape');

  // A function starter deploys and says which secrets it needs.
  await go('functions');
  await page.getByRole('button', { name: 'New function' }).click();
  await page.locator('dialog[open] .template-card', { hasText: 'Stripe webhook' }).click();
  await page.waitForSelector('dialog[open] pre.code-preview:has-text("Stripe-Signature")');
  await shot('function-templates');
  await page.locator('dialog[open] input[name="name"]').fill('stripe-hook');
  await page.locator('dialog[open]').getByRole('button', { name: 'Create' }).click();
  await page.waitForSelector('h1:has-text("stripe-hook")');
  await page.waitForSelector('text=Set STRIPE_WEBHOOK_SECRET under Secrets');
  const src = (await s.ctx.db.query(`SELECT source FROM bauta.functions WHERE name = 'stripe-hook'`)).rows[0].source;
  assert.match(src, /TOLERANCE_SECONDS/);

  // Connect: direct drivers get converted connection strings; three connection methods; many MCP clients.
  await go('connect?target=jdbc');
  await page.waitForSelector('pre.code:has-text("JDBC_URL=jdbc:postgresql://")');
  await go('connect?target=golang');
  await page.waitForSelector('pre.code:has-text("pgxpool.New")');
  // The C# client: plain .NET, ASP.NET Core & Blazor, and Unity.
  await go('connect?target=csharp');
  await page.waitForSelector('pre.code:has-text("new BautaClient(")');
  await shot('connect-csharp');
  await go('connect?target=aspnet');
  await page.waitForSelector('pre.code:has-text("WithAccessToken(token)")');
  await go('connect?target=unity');
  await page.getByRole('tab', { name: 'Commands' }).click();
  await page.waitForSelector('pre.code:has-text("netstandard2.1")');
  await go('connect?target=expo');
  await page.waitForSelector('pre.code:has-text("EXPO_PUBLIC_BAUTA_URL")');
  await go('connect?method=direct');
  await page.getByRole('tab', { name: /Session pooler/ }).click();
  await page.waitForSelector('text=DATABASE_POOLER_SESSION_URL');
  await go('mcp');
  await page.locator('select[aria-label="MCP client"]').selectOption('Codex');
  await page.waitForSelector('pre.code:has-text("bearer_token_env_var")');
  await page.locator('select[aria-label="MCP client"]').selectOption('Kiro');
  await page.waitForSelector('pre.code:has-text("mcp-remote")');
});

test('advisors: security findings with a fix, level filter, rules and the issues inbox', async () => {
  await s.ctx.db.query(`
    CREATE TABLE public.leaky (id serial PRIMARY KEY, secret_token text);
    GRANT SELECT ON public.leaky TO anon;
    CREATE VIEW public.leaky_view AS SELECT id FROM public.leaky;
    GRANT SELECT ON public.leaky_view TO anon;
  `);
  await s.ctx.schema.load();
  await go('advisors/~security');
  await page.getByRole('button', { name: /Run checks now/ }).click();
  const view = page.locator('li.finding[data-kind="security_definer_view"]', { hasText: 'public.leaky_view' });
  await view.waitFor();
  await page.locator('li.finding[data-kind="sensitive_columns_exposed"]', { hasText: 'secret_token' }).waitFor();
  await shot('advisors-security');
  // Errors only.
  await page.getByRole('tab', { name: /^Errors/ }).click();
  await page.locator('[role="tab"][aria-selected="true"]', { hasText: 'Errors' }).waitFor();
  assert.equal(await page.locator('li.finding.info').count(), 0);
  // The fix runs through the reviewed change dialog and the finding resolves on the next run.
  await page
    .locator('li.finding[data-kind="security_definer_view"]', { hasText: 'public.leaky_view' })
    .getByRole('button', { name: 'Fix…' })
    .click();
  const dlg = page.locator('dialog[open]');
  await dlg.locator('textarea[aria-label="SQL"]').waitFor();
  await dlg.getByRole('button', { name: 'Run', exact: true }).click();
  await page.waitForSelector('dialog[open]', { state: 'detached' });
  const invoker = await s.ctx.db.query(
    `SELECT reloptions::text AS o FROM pg_class WHERE oid = 'public.leaky_view'::regclass`,
  );
  assert.match(invoker.rows[0].o, /security_invoker=true/);
  await go('advisors/~security');
  await page.getByRole('button', { name: /Run checks now/ }).click();
  await page.locator('li.finding[data-kind="security_definer_view"]', { hasText: 'resolved' }).waitFor();

  // Rules: turning one off takes its findings off the list.
  await go('advisors/~rules');
  const rule = page.locator('tr[data-rule="sensitive_columns_exposed"]');
  await rule.locator('input.switch').click();
  await page.locator('.toast', { hasText: 'Rule saved' }).waitFor();
  await page.waitForLoadState('networkidle');
  assert.equal(await page.locator('tr[data-rule="sensitive_columns_exposed"] input.switch').isChecked(), false);
  await shot('advisors-rules');
  await page.locator('tr[data-rule="sensitive_columns_exposed"] input.switch').click();
  await page.waitForLoadState('networkidle');

  // A health finding's link to the logs is clickable: the Data API failed in three 5-minute windows.
  await s.ctx.db.query(`
    INSERT INTO bauta.request_stats (minute, service, route, method, status_class, count, buckets)
    SELECT date_trunc('minute', now()) - make_interval(mins => m), 'api', '/rest/v1/e2e_fail', 'GET', 5, 50, '{}'
      FROM (VALUES (1), (6), (11)) w(m)`);
  await go('advisors/~health');
  await page
    .locator('li.finding[data-kind="api_error_rate_high"] a[href="#/observability/~logs?service=api&level=error"]')
    .click();
  await page.waitForFunction(() => location.hash === '#/observability/~logs?service=api&level=error');
  await s.ctx.db.query(`DELETE FROM bauta.request_stats WHERE route = '/rest/v1/e2e_fail'`);
  await go('advisors/~health');
  await page.locator('li.finding[data-kind="api_error_rate_high"]', { hasText: 'resolved' }).waitFor();

  // Issues: advisor errors and alerts together, each linking to where it is handled.
  await s.ctx.db.query(
    `INSERT INTO bauta.alert_incidents (rule_name, severity, message) VALUES ('Disk nearly full', 'critical', '93% used')`,
  );
  await go('issues');
  await page.locator('li.finding', { hasText: 'Alert: Disk nearly full' }).waitFor();
  await page.locator('li.finding', { hasText: 'secret_token' }).getByRole('link', { name: 'Open' }).click();
  await page.locator('li.finding.focus').waitFor();

  // Categories, and a page per issue with its history (gap batch 9).
  await go('issues');
  await page.getByRole('tab', { name: /^Health · / }).click();
  await page.waitForSelector('[role=tab][aria-selected="true"]:has-text("Health")');
  await page.locator('li.finding', { hasText: 'Alert: Disk nearly full' }).waitFor();
  assert.equal(await page.locator('li.finding', { hasText: 'secret_token' }).count(), 0);
  await page.getByRole('tab', { name: /^Security · / }).click();
  await page.waitForSelector('[role=tab][aria-selected="true"]:has-text("Security")');
  await page.locator('li.finding', { hasText: 'secret_token' }).first().waitFor();
  await page.getByRole('tab', { name: /^Health · / }).click();
  await page.waitForSelector('[role=tab][aria-selected="true"]:has-text("Health")');
  await page.getByRole('link', { name: 'Alert: Disk nearly full' }).click();
  await page.waitForSelector('h1:text-is("Alert: Disk nearly full")');
  await page.locator('ol.timeline li', { hasText: 'Started firing' }).waitFor();
  await page.waitForSelector('h2:text-is("Every time this alert fired")');
  await shot('issue-detail');
  await s.ctx.db.query(`
    UPDATE bauta.alert_incidents SET resolved_at = now() WHERE resolved_at IS NULL;
    DROP VIEW public.leaky_view; DROP TABLE public.leaky;
  `);
});

test('database depth: a policy from a template, tested as a role, settings, cron, performance, replication', async () => {
  await s.ctx.db.query(`
    CREATE TABLE public.tasks (id serial PRIMARY KEY, user_id uuid, title text);
    ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;
    GRANT SELECT ON public.tasks TO authenticated;
    CREATE TABLE public.ticks (n int NOT NULL);
    INSERT INTO public.ticks VALUES (0);
  `);
  await s.ctx.schema.load();

  // Policies: every table's RLS and policies; a policy from a template, reviewed and run.
  await go('database/~policies?schema=public&q=tasks');
  const card = page.locator('section[data-table="public.tasks"]');
  await card.getByText('No policies: with RLS on').waitFor();
  await card.getByRole('button', { name: 'Policy' }).click();
  await fillDialog({ 'Start from': 'Users read their own rows' }, 'Next');
  await fillDialog({}, 'Review SQL');
  const review = page.locator('dialog[open]');
  const sql = review.locator('textarea[aria-label="SQL"]');
  await sql.waitFor();
  assert.match(await sql.inputValue(), /CREATE POLICY "users_read_their_own_rows" ON "public"\."tasks"/);
  assert.match(await sql.inputValue(), /USING \(\(select auth\.uid\(\)\) = "user_id"\)/);
  await review.getByRole('button', { name: 'Run', exact: true }).click();
  await page.waitForSelector('dialog[open]', { state: 'detached' });
  await card.locator('td', { hasText: 'users_read_their_own_rows' }).waitFor();
  await shot('database-policies');
  // Tested as a signed-in user: allowed, no rows of theirs.
  await card.getByRole('button', { name: 'Test as a role' }).click();
  await fillDialog({ 'As user': '00000000-0000-0000-0000-000000000001' }, 'Run as this role');
  await page.locator('dialog[open] .callout.good', { hasText: 'Allowed: 0 rows as authenticated' }).waitFor();
  await page.locator('dialog[open]').getByRole('button', { name: 'Close', exact: true }).last().click();

  // Database settings: a timeout for the database, then reset.
  await go('database/~settings');
  const row = page.locator('tr', { has: page.locator('code', { hasText: /^statement_timeout$/ }) });
  await row.getByRole('button', { name: 'Change' }).click();
  await fillDialog({ statement_timeout: '20s' }, 'Apply');
  await row.locator('td', { hasText: /^20s$/ }).waitFor();
  await shot('database-settings');
  await row.getByRole('button', { name: 'Reset' }).click();
  await row.locator('td', { hasText: 'default' }).waitFor();

  // Cron: a job, run now, its history.
  await go('database/~cron');
  await page.getByRole('button', { name: 'New cron job' }).click();
  await fillDialog(
    { Name: 'tick', 'Schedule (cron, UTC)': '*/10 * * * *', 'SQL to run': 'UPDATE public.ticks SET n = n + 1' },
    'Create job',
  );
  const job = page.locator('tr', { has: page.locator('a', { hasText: /^tick$/ }) }).first();
  await job.waitFor();
  // Every schedule on the project in one list (M2.7).
  await page
    .getByRole('region', { name: 'Every schedule' })
    .locator('tr', { hasText: 'SQL cron' })
    .filter({ hasText: 'tick' })
    .waitFor();
  await page.evaluate(() => document.getElementById('toasts')?.replaceChildren());
  await job.getByRole('button', { name: 'Run now' }).click();
  await page.locator('.toast', { hasText: 'tick: UPDATE 1' }).waitFor();
  assert.equal((await s.ctx.db.query(`SELECT n FROM public.ticks`)).rows[0].n, 1);
  await job.getByRole('link', { name: 'tick' }).click();
  await page.locator('section.card h2', { hasText: 'Runs of tick' }).waitFor();
  await page.locator('section.card td', { hasText: 'manual' }).waitFor();
  await shot('database-cron');

  await go('database/~performance');
  await page.waitForSelector('.stat:has-text("Index cache hit rate")');
  await go('database/~replication');
  await page.waitForSelector('.stat:has-text("WAL level")');
  await go('database/~event-triggers');
  await page.getByRole('button', { name: 'New trigger function' }).waitFor();
  await go('database/~roles');
  await page.getByRole('button', { name: 'Column privileges' }).click();
  await fillDialog({ Table: 'public.tasks' }, 'Show');
  await page.locator('h2', { hasText: 'Column privileges on public.tasks' }).waitFor();

  await s.ctx.db.query(`DELETE FROM bauta.cron_jobs; DROP TABLE public.tasks; DROP TABLE public.ticks;`);
});

test('logs and reports: histogram, top values, SQL over logs, a saved query and a custom report', async () => {
  await s.ctx.db.query(`
    INSERT INTO bauta.logs (at, service, level, event, method, path, status, duration_ms, bytes_out, ip, message)
    SELECT now() - (i || ' seconds')::interval, 'api', CASE WHEN i % 5 = 0 THEN 'error' ELSE 'info' END, 'http',
           'GET', '/rest/v1/e2e_reports', CASE WHEN i % 5 = 0 THEN 500 ELSE 200 END, i * 10, 500,
           '203.0.113.9', 'request'
      FROM generate_series(1, 20) i;
  `);

  // Logs: the volume chart, slowest first, and the top values of a field.
  await go('observability/~logs?range=1h&sort=duration&min_duration_ms=150');
  await page.locator('svg.chart[aria-label^="Log entries"]').waitFor();
  await page.locator('td', { hasText: '200 ms' }).first().waitFor();
  const top = page.locator('details.top-values');
  await top.locator('summary').click();
  await top.locator('a', { hasText: '/rest/v1/e2e_reports' }).waitFor();
  await shot('observability-logs-top');

  // Log queries: a template, run; then saved under a name.
  await go('observability/~query?range=1h');
  await page.getByRole('link', { name: 'Errors by service' }).click();
  await page.locator('p.muted', { hasText: /rows? in \d+ ms/ }).waitFor();
  await page.locator('.grid-wrap td', { hasText: /^api$/ }).first().waitFor();
  await page
    .locator('textarea[aria-label="SQL over logs"]')
    .fill(`select path, count(*) as n from api_logs where at >= :since and at < :until group by 1 order by 2 desc`);
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await page.locator('.grid-wrap td', { hasText: '/rest/v1/e2e_reports' }).waitFor();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await fillDialog({ Name: 'Busiest paths' }, 'Save');
  await page.getByRole('link', { name: 'Busiest paths' }).waitFor();
  await page.locator('section.card h3', { hasText: 'Sources' }).waitFor();
  await shot('observability-log-queries');

  // Reports: one from the traffic preset, plus a chart from a log query.
  await go('observability/~reports');
  await page.getByRole('button', { name: 'New report' }).click();
  await fillDialog({ Name: 'Weekly review' }, 'Create');
  await page.locator('h1', { hasText: 'Weekly review' }).waitFor();
  await page.locator('section.report-block h3', { hasText: 'Server errors' }).waitFor();
  await page.getByRole('button', { name: 'Add chart' }).click();
  await fillDialog({ From: 'A SQL query over logs' }, 'Next');
  await fillDialog({ Title: 'Errors per hour' }, 'Add');
  const block = page.locator('section.report-block', { has: page.locator('h3', { hasText: 'Errors per hour' }) });
  await block.locator('svg.chart').waitFor();
  await shot('observability-report');
  await block.getByRole('button', { name: 'Remove Errors per hour' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Remove' }).click();
  await block.waitFor({ state: 'detached' });

  await go('observability/~realtime');
  await page.locator('figcaption', { hasText: 'Channel authorization time, p95' }).waitFor();

  await s.ctx.db.query(
    `DELETE FROM bauta.reports; DELETE FROM bauta.log_queries; DELETE FROM bauta.logs WHERE path = '/rest/v1/e2e_reports';`,
  );
});

/** Save the settings form and wait for its toast (older toasts cleared first). */
async function saveSettings(expect: string | RegExp = 'Saved') {
  await page.evaluate(() => document.getElementById('toasts')?.replaceChildren());
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.locator('.toast', { hasText: expect }).waitFor();
}

test('settings: auth sign-up switch, password rules, test email, providers and project settings', async () => {
  await go('auth/~settings');
  await page.getByRole('heading', { name: 'User sign-ups' }).waitFor();
  await shot('auth-settings');
  // Turning sign-ups off applies at once.
  const signupSwitch = page.locator('[data-setting="AUTH_SIGNUP_ENABLED"] input.switch');
  assert.equal(await signupSwitch.isChecked(), true);
  await signupSwitch.click();
  await saveSettings();
  assert.equal(s.ctx.cfg.auth.signupEnabled, false);
  await page.locator('[data-setting="AUTH_SIGNUP_ENABLED"] .badge', { hasText: 'Changed' }).waitFor();
  // Reset returns it to the environment.
  await page.locator('[data-setting="AUTH_SIGNUP_ENABLED"]').getByRole('button', { name: 'Reset' }).click();
  await page.locator('[data-setting="AUTH_SIGNUP_ENABLED"] input.switch:checked').waitFor();
  assert.equal(s.ctx.cfg.auth.signupEnabled, true);

  // Attack protection: password rules.
  await page.locator('.settings-nav-item', { hasText: 'Attack protection' }).click();
  await page.locator('[data-setting="AUTH_PASSWORD_MIN_LENGTH"] input').fill('10');
  await page.locator('[data-setting="AUTH_PASSWORD_REQUIRED_CHARACTERS"] select').selectOption('letters_digits');
  await saveSettings();
  assert.equal(s.ctx.cfg.auth.password.minLength, 10);
  assert.equal(s.ctx.cfg.auth.password.required, 'letters_digits');
  await s.ctx.db.query(`DELETE FROM bauta.settings`);
  await s.ctx.settings?.load();

  // Emails: a test email goes through the mailer in effect.
  await go('auth/~settings?s=auth.email');
  await page.getByRole('button', { name: 'Send test email' }).click();
  await fillDialog({ 'Send to': 'ops@example.com' }, 'Send');
  await page.locator('.toast', { hasText: /test email|server log/i }).waitFor();

  // Providers are listed with whether they are on (folded into one group); the secret is sealed when stored.
  await page.locator('.settings-providers summary').click();
  await page.locator('.settings-nav-item', { hasText: 'GitHub' }).click();
  await page.getByRole('heading', { name: 'GitHub' }).waitFor();
  await page.locator('[data-setting="AUTH_GITHUB_CLIENT_ID"] input').fill('gh-client');
  await page.locator('[data-setting="AUTH_GITHUB_SECRET"] input').fill('gh-secret');
  await saveSettings();
  assert.equal(s.ctx.cfg.auth.oauth.github?.clientId, 'gh-client');
  await page.locator('.settings-nav-item', { hasText: 'GitHub' }).locator('.badge', { hasText: 'On' }).waitFor();
  const stored = await s.ctx.db.query(`SELECT value FROM bauta.settings WHERE key = 'AUTH_GITHUB_SECRET'`);
  assert.ok(!stored.rows[0].value.includes('gh-secret'));

  // Project settings: a restart-only setting says so.
  await go('settings/~api');
  await page.locator('[data-setting="API_SCHEMAS"] .badge', { hasText: 'Needs restart' }).waitFor();
  await page.locator('[data-setting="GRAPHQL_INTROSPECTION"] input.switch').click();
  await saveSettings();
  assert.equal(s.ctx.cfg.graphql.introspection, false);
  // Realtime's settings live in the Realtime module now: rail, then its sidebar (M4.C3).
  await page.click('.rail a[data-module=realtime]');
  await page.locator('#context a[href="#/settings/~realtime"]').click();
  await page.locator('[data-setting="REALTIME_MAX_CONNECTIONS"]').waitFor();
  await shot('project-settings');

  // General: the project name shows in the sidebar; the installation id; restart needs a supervisor.
  await go('settings');
  await page.locator('[data-card="project"] [data-installation-id]').waitFor();
  await page.locator('[data-setting="PROJECT_NAME"] input').fill('Acme shop');
  await saveSettings();
  await page.reload();
  await page.locator('[data-project-name]', { hasText: 'Acme shop' }).waitFor();
  assert.match(await page.title(), /Acme shop/);
  await page.locator('[data-card="restart"] .callout', { hasText: 'SERVER_RESTART_ENABLED' }).waitFor();
  // The settings file: export, then compare an edited copy and apply the one difference.
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Export changed settings' }).click(),
  ]);
  const exported = JSON.parse(readFileSync(await file.path(), 'utf8'));
  assert.equal(exported.values.PROJECT_NAME, 'Acme shop');
  const edited = join(tmpdir(), `bauta-settings-${process.pid}.json`);
  writeFileSync(edited, JSON.stringify({ ...exported, values: { ...exported.values, PROJECT_NAME: 'Acme store' } }));
  await page.locator('[data-card="config-file"] input[type=file]').setInputFiles(edited);
  await page.locator('dialog[open] [data-diff] tr[data-key="PROJECT_NAME"]').waitFor();
  await shot('settings-file-diff');
  await page.locator('dialog[open]').getByRole('button', { name: 'Apply 1 change' }).click();
  await page.locator('.toast', { hasText: 'Applied 1 change' }).waitFor();
  assert.equal(s.ctx.cfg.projectName, 'Acme store');
  await page.waitForSelector(
    '.sidebar [data-project-name]:text-is("Acme store"), [data-project-name]:text-is("Acme store")',
  );
  rmSync(edited, { force: true });
  await shot('settings-general');

  // Database: TLS status, the certificate (none: ssl is off here), the password reset.
  await page.click('.rail a[data-module=database]');
  await page.locator('#context a[href="#/settings/~database"]').click();
  await page.locator('[data-setting="DATABASE_REQUIRE_TLS"]').waitFor();
  await page.locator('[data-card="tls"]').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Download certificate' }).isDisabled(), true);
  await page.locator('[data-card="db-password"]').waitFor();
  await shot('settings-database');

  // The built-in pooler: its card lists the pools, and its settings have their own section.
  const ports = await s.pooler.start({ port: 0, sessionPort: 0, host: '127.0.0.1' });
  await s.ctx.db
    .query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'studio_pool_app') THEN CREATE ROLE studio_pool_app LOGIN; END IF; END $$;
    SET password_encryption = 'scram-sha-256'; ALTER ROLE studio_pool_app PASSWORD 'pool-pass-1'`);
  const pgmod = (await import('pg')).default;
  const viaPool = new pgmod.Client({
    host: '127.0.0.1',
    port: ports.transaction!,
    user: 'studio_pool_app',
    password: 'pool-pass-1',
    database: new URL(s.ctx.cfg.databaseUrl).pathname.slice(1),
  });
  await viaPool.connect();
  await viaPool.query('SELECT 1');
  await page.reload();
  const card = page.locator('[data-card="pooler"]');
  await card.locator('td', { hasText: 'studio_pool_app' }).waitFor();
  await card.getByText(`Transaction mode on port ${ports.transaction}`).waitFor();
  await page.locator('.settings-nav').getByRole('link', { name: 'Connection pooling' }).click();
  await page.locator('[data-setting="POOLER_DEFAULT_POOL_SIZE"]').waitFor();
  await shot('settings-database-pooling');
  await go('settings/~database');
  await card.locator('td', { hasText: 'studio_pool_app' }).waitFor();
  await card.scrollIntoViewIfNeeded();
  await shot('settings-database-pooler');
  await viaPool.end();
  await s.ctx.db.query(`DELETE FROM bauta.settings`);
  await s.ctx.settings?.load();
});

test('assistant setup, MCP setup, branches, vault and queues', async () => {
  // Without AI_API_KEY the assistant explains how to turn it on.
  await go('assistant');
  await page.waitForSelector('h2:has-text("The assistant is not set up")');

  await go('mcp');
  await page.waitForSelector('h2:has-text("AI agents (MCP)")');
  await page.locator('select[aria-label="MCP client"]').selectOption('Claude Code');
  await page.waitForSelector('pre.code:has-text("claude mcp add --transport http")');
  // Apps that sign in with OAuth need no token.
  await page.locator('select[aria-label="MCP client"]').selectOption('Claude.ai');
  await page.waitForSelector('pre.code:has-text("Add custom connector")');
  await page.locator('select[aria-label="MCP client"]').selectOption('omp');
  await page.waitForSelector('pre.code:has-text("mcpServers"):not(:has-text("Authorization"))');
  await page.locator('select[aria-label="MCP client"]').selectOption('Claude Code');
  await page.getByRole('button', { name: 'Create a read-only token' }).click();
  await page.waitForSelector('pre.code:has-text("export BAUTA_MCP_TOKEN=stp_pat_")');

  await go('database/~vault');
  await page.getByRole('button', { name: 'New secret' }).click();
  await fillDialog({ Name: 'e2e_key', Value: 'very-secret-value', Description: 'For tests' }, 'Save');
  await page.waitForSelector('td code:has-text("e2e_key")');
  assert.equal(await page.locator('text=very-secret-value').count(), 0, 'values are never shown');

  await go('database/~queues');
  await page.getByRole('button', { name: 'New queue' }).click();
  await fillDialog({ Name: 'e2e_jobs' }, 'Create');
  await page.waitForSelector('td a:has-text("e2e_jobs")');
  await page.locator('tr', { hasText: 'e2e_jobs' }).getByRole('button', { name: 'Send' }).click();
  await fillDialog({ 'Message (JSON)': '{"job": 1}' }, 'Send');
  await page.locator('td a:has-text("e2e_jobs")').click();
  await page.waitForSelector('h2:has-text("e2e_jobs: waiting messages")');
  await page.waitForSelector('td code.json:has-text("job")');

  // Semantic search (M6.16): with no model set up, the tab says so and still offers an index.
  await go('database/~search');
  await page.waitForSelector('text=No embedding model is set up');
  await page.waitForSelector('button:has-text("New search index")');

  // Branches moved to their own page; the old tab sends you there.
  await go('database/~branches');
  await page.waitForSelector('h1:text-is("Branches")');
});

test('webhooks: creating one shows the secret once', async () => {
  await go('webhooks');
  await page.getByRole('button', { name: 'New webhook' }).click();
  await fillDialog(
    { Name: 'projects-sync', URL: 'https://hooks.example.com/projects', Table: 'projects' },
    'Create webhook',
  );
  await page.waitForSelector('dialog[open] pre.secret');
  await page.locator('dialog[open]').getByRole('button', { name: 'Done' }).click();
  await page.waitForSelector('td:has-text("projects-sync")');
  await page.getByRole('link', { name: 'projects-sync' }).click();
  await page.waitForSelector('text=Recent deliveries');
  await page.locator('#content').getByRole('button', { name: 'Delete' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Delete' }).click();
  await page.waitForFunction(() => location.hash === '#/webhooks');
  await page.waitForLoadState('networkidle');
});

test('edge functions: create, edit, deploy, invoke, see logs', async () => {
  await go('functions');
  await page.getByRole('button', { name: 'New function' }).click();
  await fillDialog({ Name: 'greet' }, 'Create');
  await page.waitForSelector('h1:has-text("greet")');
  await page.fill(
    'textarea[aria-label="Function source"]',
    "Deno.serve(async (req) => { const { name } = await req.json(); console.log('greeting', name); return Response.json({ hello: name }); });",
  );
  await page.getByRole('button', { name: 'Deploy' }).click();
  await page.waitForSelector('text=v2 deployed');

  // Settings never deploy an undeployed draft, and "New function" never replaces a live one.
  await page.fill('textarea[aria-label="Function source"]', '// a draft, not deployed');
  await page.locator('#content').getByRole('button', { name: 'Settings' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Save' }).click();
  await page.waitForSelector('text=undeployed edits are still in the editor');
  assert.equal(await page.inputValue('textarea[aria-label="Function source"]'), '// a draft, not deployed');
  const live = (await s.ctx.db.query(`SELECT source FROM bauta.functions WHERE name = 'greet'`)).rows[0].source;
  assert.match(live, /hello: name/);
  await go('functions');
  await page.getByRole('button', { name: 'New function' }).click();
  await fillDialog({ Name: 'greet' }, 'Create');
  await page.waitForSelector('text=already exists');
  assert.match(
    (await s.ctx.db.query(`SELECT source FROM bauta.functions WHERE name = 'greet'`)).rows[0].source,
    /hello: name/,
  );
  await page.waitForSelector('h1:has-text("greet")');
  await page.getByRole('button', { name: 'Invoke' }).click();
  await page.waitForSelector('.callout.good:has-text("200")');
  await page.waitForSelector('pre:has-text("Ada")');
  // The log panel updates on its own after an invocation.
  await page.locator('details.log-entry summary').first().click();
  await shot('functions');
  await page.waitForSelector('pre:has-text("[log] greeting Ada")');

  // Each section of a function has its own tab and address; switching keeps the editor's draft.
  const tabs = page.getByRole('tablist', { name: 'greet sections' });
  await page.fill('textarea[aria-label="Function source"]', '// kept across tabs');
  await tabs.getByRole('tab', { name: 'Settings' }).click();
  await page.locator('[data-tab="settings"] dd', { hasText: '/functions/v1/greet' }).waitFor();
  assert.match(page.url(), /#\/functions\/greet\?tab=settings$/);
  await tabs.getByRole('tab', { name: 'Code and test' }).click();
  assert.equal(await page.inputValue('textarea[aria-label="Function source"]'), '// kept across tabs');
  await page.reload();
  await page.waitForSelector('textarea[aria-label="Function source"]');

  // Schedules: create, run now, pause.
  await tabs.getByRole('tab', { name: 'Schedules' }).click();
  await page.getByRole('button', { name: 'New schedule' }).click();
  await fillDialog({ Name: 'nightly', 'JSON body sent with each run (optional)': '{"name": "Cron"}' }, 'Create');
  await page.waitForSelector('td code:has-text("0 2 * * *")');
  await page.getByRole('button', { name: 'Run nightly now' }).click();
  await page.waitForSelector('td .badge.good:has-text("200")');
  await page.getByRole('button', { name: 'Runs of nightly' }).click();
  await page.locator('dialog[open] .badge.good', { hasText: '200' }).waitFor();
  await page.locator('dialog[open]').getByRole('button', { name: 'Close', exact: true }).last().click();
  await page.getByRole('button', { name: 'Pause' }).click();
  await page.waitForSelector('.badge.warn:has-text("paused")');
  await shot('function-schedules');

  // Invocation history: filter by trigger and status, and search the console output.
  await tabs.getByRole('tab', { name: 'Code and test' }).click();
  const history = page.locator('.card', { has: page.locator('h2', { hasText: /^Invocations$/ }) });
  await history.getByLabel('Trigger').selectOption('schedule');
  await history.locator('details.log-entry .badge', { hasText: 'scheduled' }).first().waitFor();
  await history.getByLabel('Trigger').selectOption('');
  await history.getByLabel('Status').selectOption('5xx');
  await history.getByText('No invocations match these filters.').waitFor();
  await history.getByLabel('Status').selectOption('');
  await history.getByLabel('Search invocations').fill('greeting Ada');
  await history.locator('details.log-entry').first().waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.card details.log-entry').length === 1);
});

test('backups: back up, see the restore test pass, restore into a new database', async () => {
  await go('backups');
  await page.getByRole('button', { name: 'Back up now' }).click();
  // The page refreshes itself while the backup and its restore test run.
  await page.waitForSelector('.badge:has-text("restore test passed")', { timeout: 60_000 });
  await page.locator('details.log-entry summary').first().click();
  await page.waitForSelector('li:has-text("expected row counts")');
  await shot('backups');
  await page.getByRole('button', { name: 'Restore…' }).first().click();
  await page.getByRole('button', { name: /Into a new database/ }).click();
  await fillDialog({ 'New database name': 'studio_restore_check' }, 'Restore');
  await page.waitForSelector('p:has-text("into studio_restore_check")', { state: 'attached', timeout: 60_000 });
  await s.ctx.db.query('DROP DATABASE IF EXISTS studio_restore_check WITH (FORCE)');
  await go('overview');
  await page.waitForSelector('.badge:has-text("restore tested")');
});

test('security center and firewall tester', async () => {
  await go('security');
  await page.waitForSelector('h2:has-text("Posture audit")');
  await page.fill('textarea[aria-label="Sample request content"]', '1; DROP TABLE users; SELECT pg_sleep(5)');
  await page.getByRole('button', { name: 'Test', exact: true }).click();
  await page.waitForSelector('.callout:has-text("would be blocked")');
  await shot('security');
  // Applying retention deletes history: it asks first, and Cancel deletes nothing.
  const before = (await s.ctx.db.query(`SELECT count(*)::int AS n FROM sentinel.events`)).rows[0].n;
  await page.locator('#retention').getByRole('button', { name: 'Apply now' }).click();
  await page.waitForSelector('dialog[open]:has-text("cannot be undone")');
  await page.locator('dialog[open]').getByRole('button', { name: 'Cancel' }).click();
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM sentinel.events`)).rows[0].n, before);
});

test('licence: unlicensed with its installation id, activate a pasted licence, see entitlements and history', async () => {
  const key = generateSigningKey();
  trustKeyForTests('studio-e2e', key.publicKey);
  await go('licence');
  await page.waitForSelector('text=No licence');
  const id = (await page.locator('dd code').first().textContent())!.trim();
  assert.match(id, /^[0-9a-f-]{36}$/);
  const now = Date.now();
  const text = signLicence(
    {
      v: 1,
      kid: 'studio-e2e',
      id: 'lic_studioe2e1',
      licensee: 'Acme Ltd',
      plan: 'professional',
      edition: 'self-hosted',
      installations: [id],
      entitlements: { production_installations: 1, projects: 5, studio_members: null, features: ['advanced_sentinel'] },
      issued_at: new Date(now).toISOString(),
      starts_at: new Date(now - 86_400_000).toISOString(),
      expires_at: new Date(now + 365 * 86_400_000).toISOString(),
      grace_days: 30,
    },
    key.privateKeyPem,
  );
  await page.getByRole('button', { name: 'Activate licence' }).click();
  await fillDialog({ Licence: text }, 'Activate');
  await page.waitForSelector('[role=status]:has-text("Active")');
  await page.waitForSelector('text=Acme Ltd');
  await page.waitForSelector('text=Professional (self-hosted)');
  await page.waitForSelector('td:has-text("Licence activated")');
  await shot('licence');
});

test('API: keys shown once and revoked, generated docs, GraphQL, event webhooks, audit search and export', async () => {
  await go('api');
  await page.waitForSelector('td strong:text-is("default")');
  await page.getByRole('button', { name: 'New secret key' }).click();
  await fillDialog({ Name: 'backend' }, 'Create key');
  const secret = page.locator('dialog[open]', { hasText: 'shown only once' });
  await secret.locator('code', { hasText: 'bauta_secret_' }).waitFor();
  await shot('api-secret-key');
  await secret.getByRole('button', { name: 'Done' }).click();
  await page.waitForSelector('td strong:text-is("backend")');
  await shot('api-keys');
  await page.locator('tr', { hasText: 'backend' }).getByRole('button', { name: 'Revoke' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Revoke' }).click();
  await page.waitForSelector('summary:has-text("Revoked keys (1)")');

  await go('api/~docs');
  await page.waitForSelector('h2:text-is("Introduction")');
  await page.locator('.docs-nav a[href*="t=table%3A"]').first().click();
  await page.waitForSelector('.docs-body h3:text-is("Read rows")');
  await page.getByRole('link', { name: 'curl' }).click();
  await page.waitForSelector('.docs-body pre:has-text("curl -X GET")');
  await shot('api-docs');

  // Authentication and user management, in both languages.
  await page.locator('.docs-nav a', { hasText: 'Authentication' }).click();
  await page.waitForSelector('[data-docs=auth] pre:has-text("/auth/v1/token?grant_type=password")');
  await page.getByRole('link', { name: 'JavaScript' }).click();
  await page.waitForSelector('[data-docs=auth] pre:has-text("bauta.auth.signInWithPassword")');
  await page.waitForSelector('[data-docs=auth] pre:has-text("bauta.auth.mfa.enroll")');
  await page.waitForSelector('[data-docs=auth] [data-enabled-methods]');
  await shot('api-docs-auth');
  await page.locator('.docs-nav a', { hasText: 'User management' }).click();
  await page.waitForSelector('[data-docs=users] pre:has-text("admin.auth.admin.createUser")');
  await page.waitForSelector('[data-docs=users] .callout.warn:has-text("secret key")');
  await page.getByRole('link', { name: 'curl' }).click();
  await page.waitForSelector('[data-docs=users] pre:has-text("/auth/v1/admin/users")');

  await go('api/~graphql');
  await page.getByRole('button', { name: 'Run' }).click();
  await page.waitForSelector('.gql-result:has-text("data")');
  await page.waitForSelector('.gql-explorer h3');
  await shot('api-graphql');

  await go('api/~events');
  await page.waitForSelector('text=No event webhooks yet');
  await page.getByRole('button', { name: 'New event webhook' }).click();
  await fillDialog(
    { Name: 'Ops feed', 'Endpoint URL': 'https://hooks.example.com/bauta', Events: 'member.*, api_key.*' },
    'Create webhook',
  );
  const whsec = page.locator('dialog[open]', { hasText: 'Signing secret' });
  await whsec.locator('code', { hasText: 'whsec_' }).waitFor();
  await whsec.getByRole('button', { name: 'Done' }).click();
  await page.waitForSelector('td strong:text-is("Ops feed")');
  await page.waitForSelector('code.tag:text-is("member.*")');
  await shot('api-event-webhooks');
  // Each endpoint has its own page (#/api/~webhooks/<id>) with its deliveries.
  await page.getByRole('link', { name: 'Deliveries' }).click();
  await page.waitForSelector('h1:has-text("Ops feed")');
  assert.match(page.url(), /#\/api\/~webhooks\/[0-9a-f-]{36}$/);
  await page.waitForSelector('dd code:text-is("https://hooks.example.com/bauta")');
  await page.getByRole('link', { name: 'Failed' }).click();
  await page.waitForSelector('text=No failed deliveries.');
  assert.match(page.url(), /\?status=failed$/);
  await page.getByRole('link', { name: '← All event webhooks' }).click();
  await page.waitForSelector('td strong:text-is("Ops feed")');
  await page.getByRole('button', { name: 'Delete' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Delete' }).click();
  await page.waitForSelector('text=No event webhooks yet');

  await go('logs?action=api_key.*');
  await page.waitForSelector('.badge:text-is("api_key.revoke")');
  await page.waitForSelector('.badge:text-is("api_key.create")');
  assert.equal(await page.locator('input[name=action]').inputValue(), 'api_key.*');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Export CSV' }).click(),
  ]);
  assert.equal(download.suggestedFilename(), 'audit-log.csv');
  await page.fill('input[name=q]', 'no-such-thing-anywhere');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.waitForSelector('text=No entries match these filters.');
  await shot('audit-log-search');
});

test('storage: vector buckets with similarity search, analytics buckets, URL signing keys', async () => {
  const api = (path: string, body?: object) =>
    fetch(`${base}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { apikey: serviceKey, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });

  // Vector buckets: create a bucket and an index in Studio, add vectors from "the server", search.
  await go('storage/~vectors');
  await page.waitForSelector('text=No vector buckets yet');
  await page.getByRole('button', { name: 'New vector bucket' }).click();
  await fillDialog({ Name: 'embeddings' }, 'Create');
  await page.waitForSelector('text=No indexes');
  await page.getByRole('button', { name: 'New index' }).click();
  await fillDialog({ Name: 'docs', Dimensions: '3', Distance: 'cosine' }, 'Create');
  await page.waitForSelector('td a:text-is("docs")');
  const put = await api('/storage/v1/vector/PutVectors', {
    vectorBucketName: 'embeddings',
    indexName: 'docs',
    vectors: [
      { key: 'cats', data: { float32: [1, 0, 0] }, metadata: { lang: 'en' } },
      { key: 'kittens', data: { float32: [0.9, 0.1, 0] }, metadata: { lang: 'en' } },
      { key: 'katzen', data: { float32: [0.95, 0.05, 0] }, metadata: { lang: 'de' } },
      { key: 'cars', data: { float32: [0, 0, 1] }, metadata: { lang: 'en' } },
    ],
  });
  assert.equal(put.status, 200);
  await page.locator('td a', { hasText: 'docs' }).click();
  await page.waitForSelector('td code:text-is("kittens")');
  await page.locator('tr', { hasText: 'cats' }).first().getByRole('button', { name: 'Find similar' }).click();
  await page.waitForSelector('h2:text-is("Nearest to cats")');
  const order = await page.locator('h2:text-is("Nearest to cats") + table tbody td:first-child').allTextContents();
  assert.deepEqual(order, ['cats', 'katzen', 'kittens', 'cars']);
  await page.getByLabel('Metadata filter (JSON)').fill('{"lang": "en"}');
  await page.locator('tr', { hasText: 'cats' }).first().getByRole('button', { name: 'Find similar' }).click();
  await page.waitForFunction(() => document.querySelectorAll('h2 + table tbody tr').length === 3);
  await shot('storage-vectors');

  // Analytics buckets: create one, then a table from "an engine" through the Iceberg catalog.
  await go('storage/~analytics');
  await page.getByRole('button', { name: 'New analytics bucket' }).click();
  await fillDialog({ Name: 'lake' }, 'Create');
  await page.waitForSelector('dd code:text-is("lake")');
  const ice = (path: string, body?: object) =>
    fetch(`${base}/storage/v1/iceberg/v1/lake${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${serviceKey}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  assert.equal((await ice('/namespaces', { namespace: ['web'] })).status, 200);
  const t = await ice('/namespaces/web/tables', {
    name: 'pageviews',
    schema: {
      type: 'struct',
      fields: [
        { id: 1, name: 'path', required: true, type: 'string' },
        { id: 2, name: 'at', required: false, type: 'timestamptz' },
      ],
    },
  });
  assert.equal(t.status, 200);
  await go('storage/~analytics');
  await page.locator('td a', { hasText: 'lake' }).click();
  await page.waitForSelector('td code:text-is("web.pageviews")');
  await page.waitForSelector('text=path string not null, at timestamptz');
  await page.waitForSelector('.doc-example strong:text-is("PyIceberg")');
  await shot('storage-analytics');
  // Analytics buckets stay off the ordinary bucket list.
  await go('storage');
  assert.equal(await page.locator('a', { hasText: /^lake$/ }).count(), 0);

  // URL signing keys: rotate, then revoke the legacy key.
  await go('storage/~s3');
  await page.waitForSelector('h2:text-is("URL signing keys")');
  await page.waitForSelector('tr:has(code:text-is("legacy")) .badge:text-is("current")');
  await page.getByRole('button', { name: 'New signing key' }).click();
  await fillDialog({ 'Why (optional)': 'Rotation drill', 'Start signing with it now': true }, 'Create');
  await page.waitForSelector('tr:has(code:text-is("legacy")) .badge:text-is("previous")');
  await page.locator('tr', { hasText: 'legacy' }).getByRole('button', { name: 'Revoke' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Revoke' }).click();
  await page.waitForSelector('tr:has(code:text-is("legacy")) .badge:text-is("revoked")');
  await shot('storage-signing-keys');
});

test('realtime inspector: join as anon, see broadcasts both ways, presence and database changes', async () => {
  const { default: WS } = await import('ws');
  const waitFor = async (fn: () => boolean) => {
    for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(fn());
  };
  await s.ctx.db.query(`
    CREATE TABLE public.inspector_notes (id serial PRIMARY KEY, body text NOT NULL);
    GRANT SELECT ON public.inspector_notes TO anon;
    SELECT realtime.enable('public.inspector_notes');
  `);
  await s.ctx.schema.load();
  await go('realtime/inspector');
  await page.getByLabel('Channel', { exact: true }).fill('lobby');
  await page.getByRole('button', { name: 'Join channel' }).click();
  await page.waitForSelector('text=can send');

  // Another client on the same channel.
  const anon = await s.ctx.jwt.anonKey;
  const other = new WS(`${base.replace('http', 'ws')}/realtime/v1/websocket?apikey=${anon}`);
  const got: any[] = [];
  other.on('message', (m) => got.push(JSON.parse(m.toString())));
  await new Promise((r) => other.once('open', r));
  other.send(JSON.stringify({ type: 'join', id: 'j', topic: 'lobby' }));
  await waitFor(() => got.some((m) => m.type === 'joined'));
  other.send(JSON.stringify({ type: 'broadcast', id: 'b', topic: 'lobby', event: 'wave', payload: { from: 'node' } }));
  await page.waitForSelector('td:text-is("wave")');

  // Studio sends; the other client receives.
  await page.getByRole('button', { name: 'Send broadcast' }).click();
  await fillDialog({ Event: 'hello' }, 'Send');
  await waitFor(() => got.some((m) => m.type === 'broadcast' && m.event === 'hello' && m.payload.text === 'hello'));
  await page.waitForSelector('td:text-is("hello")'); // its own, with "receive my own broadcasts"

  await page.getByRole('button', { name: 'Track presence' }).click();
  await fillDialog({}, 'Track');
  await page.waitForSelector('h3:text-is("Present (1)")');
  await waitFor(() => got.some((m) => m.type === 'presence_diff'));

  await page.getByRole('button', { name: 'Listen to database changes' }).click();
  await fillDialog({ 'Table (public schema)': 'inspector_notes', Events: 'INSERT' }, 'Listen');
  await page.waitForSelector('td:text-is("listening")');
  await s.ctx.db.query(`INSERT INTO public.inspector_notes (body) VALUES ('seen live')`);
  await page.waitForSelector('td:text-is("INSERT inspector_notes")');
  await page.waitForSelector('pre:has-text("seen live")');
  await shot('realtime-inspector');
  await page.getByLabel('Filter messages').fill('wave');
  assert.equal(await page.locator('td:text-is("hello")').count(), 0);
  await page.getByRole('button', { name: 'Leave' }).click();
  await page.waitForSelector('text=Not connected.');
  other.close();
});

test('storage and realtime policies: grouped by bucket, created from templates', async () => {
  await s.ctx.db.query(`INSERT INTO storage.buckets (id, public) VALUES ('avatars', false) ON CONFLICT DO NOTHING`);

  // Storage: a per-user folder policy for one bucket, from a template, reviewed and run.
  await go('storage/~policies');
  const bucket = page.locator('section[data-bucket="avatars"]');
  await bucket.getByText('No policies: only the service role').waitFor();
  await bucket.getByRole('button', { name: 'Policy for avatars' }).click();
  await fillDialog({ 'Start from': 'Users manage files in a folder named after their user id' }, 'Next');
  await fillDialog({}, 'Review SQL');
  const review = page.locator('dialog[open]');
  const sql = review.locator('textarea[aria-label="SQL"]');
  await sql.waitFor();
  const text = await sql.inputValue();
  assert.match(text, /CREATE POLICY "avatars_own_folder" ON "storage"\."objects"/);
  assert.match(text, /FOR ALL/);
  assert.match(
    text,
    /USING \(bucket_id = 'avatars' AND \(storage\.foldername\(name\)\)\[1\] = \(select auth\.uid\(\)\)::text\)/,
  );
  await review.getByRole('button', { name: 'Run', exact: true }).click();
  await page.waitForSelector('dialog[open]', { state: 'detached' });
  await bucket.locator('td', { hasText: 'avatars_own_folder' }).waitFor();
  await shot('storage-policies');
  const pol = await s.ctx.db.query(
    `SELECT cmd, roles::text[] AS roles FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'avatars_own_folder'`,
  );
  assert.deepEqual(pol.rows, [{ cmd: 'ALL', roles: ['authenticated'] }]);

  // Realtime: receiving broadcasts on room:* topics.
  await go('realtime/policies');
  const rt = page.locator('section[data-table="realtime.messages"]');
  await rt.getByText('No policies').waitFor();
  await page.locator('#content').getByRole('button', { name: 'New policy' }).click();
  await fillDialog({ 'Start from': 'Signed-in users receive broadcasts', 'Only topics matching': 'room:%' }, 'Next');
  await fillDialog({}, 'Review SQL');
  const rsql = page.locator('dialog[open] textarea[aria-label="SQL"]');
  await rsql.waitFor();
  assert.match(
    await rsql.inputValue(),
    /USING \(realtime\.messages\.extension = 'broadcast' AND realtime\.topic\(\) LIKE 'room:%'\)/,
  );
  await page.locator('dialog[open]').getByRole('button', { name: 'Run', exact: true }).click();
  await page.waitForSelector('dialog[open]', { state: 'detached' });
  await rt.locator('td', { hasText: 'room_receive_broadcast' }).waitFor();
  await rt.getByText('join and receive').waitFor();
  await shot('realtime-policies');
  await s.ctx.db.query(
    `DROP POLICY avatars_own_folder ON storage.objects;
     DROP POLICY room_receive_broadcast ON realtime.messages;`,
  );
});

test('integrations: connect another Postgres, test it, import remote tables and preview them', async () => {
  const adminUrl = new URL(s.ctx.cfg.databaseUrl);
  const remoteName = 'bauta_e2e_remote_shop';
  const admin = new pg.Client({ connectionString: s.ctx.cfg.databaseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${remoteName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${remoteName}`);
  await admin.end();
  const remote = new pg.Client({
    connectionString: Object.assign(new URL(adminUrl), { pathname: `/${remoteName}` }).toString(),
  });
  await remote.connect();
  await remote.query(`CREATE TABLE public.orders (id int PRIMARY KEY, customer text);
                      INSERT INTO public.orders VALUES (1, 'ada'), (2, 'grace');
                      CREATE TABLE public.refunds (id int PRIMARY KEY);`);
  await remote.end();
  try {
    await go('integrations');
    await page.locator('a.template-card', { hasText: 'PostgreSQL' }).click();
    await fillDialog(
      {
        Name: 'shop',
        Host: adminUrl.hostname,
        Port: adminUrl.port || '5432',
        Database: remoteName,
        'SSL mode': 'disable',
        User: decodeURIComponent(adminUrl.username) || 'postgres',
        Description: 'Orders from the shop',
      },
      'Connect',
    );
    await page.waitForSelector('h1:text-is("shop")');
    await page.getByRole('button', { name: 'Test connection' }).click();
    await page.waitForSelector('.badge.good:text-is("Connected")');
    await page.waitForSelector('h2:text-is("Remote tables (2)")');
    await page.getByLabel('public.orders').check();
    await page.getByRole('button', { name: 'Import selected' }).click();
    await page.waitForSelector('h2:text-is("Foreign tables (1)")');
    await page.waitForSelector('td code:text-is("shop.orders")');
    await shot('integrations-wrapper');
    await page.getByRole('button', { name: 'Preview' }).click();
    await page.waitForSelector('dialog td:text-is("grace")');
    await page.keyboard.press('Escape');
    await go('integrations/wrappers');
    await page.waitForSelector('td:text-is("Orders from the shop")');
  } finally {
    await s.ctx.db.query(`DROP SERVER IF EXISTS shop CASCADE`);
    const a2 = new pg.Client({ connectionString: s.ctx.cfg.databaseUrl });
    await a2.connect();
    await a2.query(`DROP DATABASE IF EXISTS ${remoteName} WITH (FORCE)`);
    await a2.end();
  }
});

test('integrations: a Supabase Wrappers service is set up from its form and its objects', async () => {
  // A stand-in for the handler the wrappers extension provides.
  await s.ctx.db.query(`
    CREATE FUNCTION public.stripe_fdw_handler() RETURNS fdw_handler
      AS '$libdir/postgres_fdw', 'postgres_fdw_handler' LANGUAGE C STRICT;`);
  try {
    await go('integrations');
    await page.waitForSelector('[data-section=supabase-wrappers] .template-card.disabled[data-kind=bigquery]');
    await shot('integrations-services');
    await page.locator('[data-section=supabase-wrappers] a.template-card', { hasText: 'Stripe' }).click();
    await fillDialog({ Name: 'billing', 'Secret key': 'sk_test_e2e' }, 'Connect');
    await page.waitForSelector('h1:text-is("billing")');
    await page.waitForSelector('a:has-text("Stripe wrapper documentation")');
    await page.getByRole('button', { name: 'New foreign table' }).click();
    await fillDialog({ 'Table of': 'Subscriptions' }, 'Next');
    const dlg = page.locator('dialog[open]');
    assert.equal(await dlg.locator('label', { hasText: 'Table name' }).locator('input').inputValue(), 'subscriptions');
    assert.match(await dlg.locator('textarea').inputValue(), /attrs jsonb/);
    await dlg.getByRole('button', { name: 'Create' }).click();
    await page.waitForSelector('h2:text-is("Foreign tables (1)")');
    await page.waitForSelector('td code:text-is("billing.subscriptions")');
    await shot('integrations-stripe');
  } finally {
    await s.ctx.db.query(`DROP SERVER IF EXISTS billing CASCADE`);
    await s.ctx.db.query(`DROP FOREIGN DATA WRAPPER IF EXISTS stripe_wrapper CASCADE`);
    await s.ctx.db.query(`DROP FUNCTION IF EXISTS public.stripe_fdw_handler()`);
    await s.ctx.db.query(`DELETE FROM vault.secrets WHERE name LIKE 'wrapper:%'`);
  }
});

test('integrations: a pipeline sends a publication into an analytics bucket as Iceberg changelogs', async (t) => {
  const level = await s.ctx.db.query(`SHOW wal_level`);
  if (level.rows[0].wal_level !== 'logical') return t.skip('wal_level is not logical');
  const auth = { authorization: `Bearer ${serviceKey}`, 'content-type': 'application/json' };
  await fetch(`${base}/admin/v1/storage/analytics-buckets`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ name: 'e2e-lake' }),
  });
  await s.ctx.db
    .query(`CREATE TABLE public.e2e_lake_orders (id int PRIMARY KEY, customer text, total numeric(10,2), placed timestamptz DEFAULT now());
                        INSERT INTO public.e2e_lake_orders (id, customer, total) VALUES (1, 'ada', 12.5), (2, 'grace', 7);
                        CREATE PUBLICATION e2e_lake FOR TABLE public.e2e_lake_orders;`);
  try {
    await go('integrations/pipelines');
    await page.getByRole('button', { name: 'New pipeline' }).click();
    await fillDialog(
      { Name: 'to-lake', 'Tables (a publication)': 'e2e_lake', 'Send to': 'Analytics bucket (Iceberg)' },
      'Next',
    );
    await page.waitForSelector('dialog[open] :text("_bauta_op")');
    await fillDialog(
      { 'Analytics bucket': 'e2e-lake', 'Seconds between commits (fewer, larger files)': '0' },
      'Create pipeline',
    );
    await page.waitForSelector('h1:text-is("to-lake")');
    await page.waitForSelector('.badge.good:text-is("streaming")', { timeout: 30_000 });
    await s.ctx.db.query(`INSERT INTO public.e2e_lake_orders (id, customer, total) VALUES (3, 'linus', 1);
                          UPDATE public.e2e_lake_orders SET total = 13 WHERE id = 1`);
    // The page refreshes itself: the table's counts move as the changes land.
    const row = page.locator('tr', { has: page.locator('code:text-is("public.e2e_lake_orders")') });
    await row.locator('td:nth-child(4):text-is("1")').waitFor({ timeout: 30_000 });
    await row.locator('td:nth-child(5):text-is("1")').waitFor();
    await page.waitForSelector('a:text("Open the analytics bucket")');
    await shot('integrations-pipeline-lake');
    await row.getByRole('button', { name: 'Columns' }).click();
    const d = page.locator('dialog[open]');
    await d.locator('code:text-is("to_lake.public_e2e_lake_orders_changelog")').waitFor();
    await d
      .locator('tr', { has: page.locator('code:text-is("total")') })
      .locator('td:text-is("decimal(10, 2)")')
      .waitFor();
    await shot('integrations-pipeline-mapping');
    await d.getByLabel('Close').click();
    const tables = await (await fetch(`${base}/admin/v1/storage/analytics-buckets/e2e-lake`, { headers: auth })).json();
    const tbl = tables.tables.find((x: any) => x.name === 'public_e2e_lake_orders_changelog');
    assert.ok(tbl && tbl.records >= 4, JSON.stringify(tables));
  } finally {
    for (const r of (await s.ctx.db.query(`SELECT id FROM bauta.pipelines WHERE name = 'to-lake'`)).rows)
      await fetch(`${base}/admin/v1/pipelines/${r.id}`, { method: 'DELETE', headers: auth }).catch(() => {});
    await s.ctx.db.query(`DROP PUBLICATION IF EXISTS e2e_lake; DROP TABLE IF EXISTS public.e2e_lake_orders`);
  }
});

test('integrations: a pipeline copies a publication into another database and streams changes', async (t) => {
  const level = await s.ctx.db.query(`SHOW wal_level`);
  if (level.rows[0].wal_level !== 'logical') return t.skip('wal_level is not logical');
  const adminUrl = new URL(s.ctx.cfg.databaseUrl);
  const destName = 'bauta_e2e_pipeline_dest';
  const admin = new pg.Client({ connectionString: s.ctx.cfg.databaseUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${destName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${destName}`);
  await admin.end();
  await s.ctx.db.query(`CREATE TABLE public.e2e_pipe_orders (id int PRIMARY KEY, customer text);
                        INSERT INTO public.e2e_pipe_orders VALUES (1, 'ada'), (2, 'grace');
                        CREATE PUBLICATION e2e_pipe FOR TABLE public.e2e_pipe_orders;`);
  const dest = () => Object.assign(new URL(adminUrl), { pathname: `/${destName}` }).toString();
  try {
    await go('integrations/pipelines');
    await page.getByRole('button', { name: 'New pipeline' }).click();
    await fillDialog(
      { Name: 'to-warehouse', 'Tables (a publication)': 'e2e_pipe', 'Send to': 'PostgreSQL database' },
      'Next',
    );
    await fillDialog(
      {
        Host: adminUrl.hostname,
        Port: adminUrl.port || '5432',
        Database: destName,
        User: decodeURIComponent(adminUrl.username) || 'postgres',
        'SSL mode': 'disable',
      },
      'Create pipeline',
    );
    await page.waitForSelector('h1:text-is("to-warehouse")');
    await page.waitForSelector('.badge.good:text-is("streaming")', { timeout: 30_000 });
    await s.ctx.db.query(`INSERT INTO public.e2e_pipe_orders VALUES (3, 'linus')`);
    const c = new pg.Client({ connectionString: dest() });
    await c.connect();
    try {
      let rows: { id: number }[] = [];
      for (let i = 0; i < 60 && rows.length < 3; i++) {
        await new Promise((r) => setTimeout(r, 500));
        rows = (await c.query(`SELECT id FROM public.e2e_pipe_orders ORDER BY id`).catch(() => ({ rows: [] }))).rows;
      }
      assert.deepEqual(
        rows.map((r) => r.id),
        [1, 2, 3],
      );
    } finally {
      await c.end();
    }
    await page.waitForSelector('td code:text-is("public.e2e_pipe_orders")');
    await shot('integrations-pipeline');
    await page.getByRole('button', { name: 'Pause' }).click();
    await page.waitForSelector('.badge:text-is("paused")');
    await page.getByRole('button', { name: 'Delete' }).click();
    await page.locator('dialog[open]').getByRole('button', { name: 'Delete' }).click();
    await page.waitForSelector('h1:text-is("Pipelines")');
  } finally {
    for (const r of (await s.ctx.db.query(`SELECT id FROM bauta.pipelines WHERE name = 'to-warehouse'`)).rows)
      await fetch(`${base}/admin/v1/pipelines/${r.id}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${serviceKey}` },
      }).catch(() => {});
    await s.ctx.db.query(`DROP PUBLICATION IF EXISTS e2e_pipe; DROP TABLE IF EXISTS public.e2e_pipe_orders`);
    const a2 = new pg.Client({ connectionString: s.ctx.cfg.databaseUrl });
    await a2.connect();
    await a2.query(`DROP DATABASE IF EXISTS ${destName} WITH (FORCE)`);
    await a2.end();
  }
});

test('database: add a read replica, see its lag, and REST reads served by it', async (t) => {
  const standby = process.env.TEST_REPLICA_DATABASE_URL;
  if (!standby) return t.skip('TEST_REPLICA_DATABASE_URL is not set');
  const u = new URL(standby);
  const dbname = new URL(s.ctx.cfg.databaseUrl).pathname.slice(1);
  try {
    await go('database/~replicas');
    await page.getByRole('button', { name: 'Add replica' }).click();
    await fillDialog(
      {
        Name: 'eu-1',
        Host: u.hostname,
        Port: u.port || '5432',
        Database: dbname,
        User: decodeURIComponent(u.username) || 'postgres',
        'SSL mode': 'disable',
        Region: 'eu-west',
      },
      'Check and add',
    );
    await page.waitForSelector('.badge.good:text-is("healthy")', { timeout: 20_000 });
    await page.waitForSelector('code:text-is("' + `${u.hostname}:${u.port || 5432}/${dbname}` + '")');
    await shot('database-replicas');
    await page.getByRole('button', { name: 'Remove eu-1' }).click();
    await page.locator('dialog[open]').getByRole('button', { name: 'Remove' }).click();
    await page.waitForSelector('text=No read replicas.');
  } finally {
    await s.ctx.db.query(`DELETE FROM bauta.read_replicas WHERE name = 'eu-1'`);
  }
});

test('database: failover shows the primary and its standby', async () => {
  await page.goto(`${base}/studio/#/database/~failover`);
  await page.waitForSelector('text=No standby is set up');
  const standby = process.env.TEST_REPLICA_DATABASE_URL;
  if (!standby) return;
  const u = new URL(standby);
  const host = `${u.hostname}:${u.port || 5432}`;
  s.ctx.cfg.failover.hosts = [host];
  try {
    await page.goto(`${base}/studio/#/database`);
    await page.goto(`${base}/studio/#/database/~failover`);
    await page.waitForSelector('.badge.good:text-is("primary")');
    await page.waitForSelector('.badge.good:text-is("standby, streaming")', { timeout: 20_000 });
    await page.waitForSelector('button:text-is("Switch over")');
    await shot('database-failover');
  } finally {
    s.ctx.cfg.failover.hosts = [];
  }
});

test('branches: create, fall behind main, sync, open a merge request, connect', async () => {
  const onBranch = async (database: string, sql: string) => {
    const u = new URL(s.ctx.cfg.databaseUrl);
    u.pathname = `/${database}`;
    const c = new pg.Client({ connectionString: u.toString() });
    await c.connect();
    try {
      await c.query(sql);
    } finally {
      await c.end();
    }
  };
  try {
    await go('branches');
    await page.getByRole('button', { name: 'New branch' }).click();
    await fillDialog({ Name: 'e2e-feature' }, 'Create branch');
    await page.waitForSelector('h1:text-is("e2e-feature")', { timeout: 60_000 });
    const b = (await s.branches.list()).find((x) => x.name === 'e2e-feature')!;
    await onBranch(b.database, `CREATE TABLE public.e2e_tags (id int PRIMARY KEY, label text)`);
    await s.ctx.db.query(`CREATE TABLE public.e2e_from_main (id int PRIMARY KEY)`);
    await page.reload();
    await page.waitForSelector('.stat:has-text("Behind main by") :text-is("1 change")');
    await page.waitForSelector('li:has(code:text-is("public.e2e_tags"))');
    await page.getByRole('button', { name: 'Sync from main' }).click();
    await page.waitForSelector('.stat:has-text("Behind main by") :text-is("0 changes")');
    await page.getByRole('button', { name: 'Open merge request' }).click();
    await fillDialog({ Title: 'Add tags', 'Notes (Markdown)': 'Adds a **tags** table.' }, 'Open merge request');
    await page.waitForSelector('h2:text-is("Add tags")');
    await page.waitForSelector('.md strong:text-is("tags")');
    await page.waitForSelector(`.copy-row code:has-text("/${b.database}")`);
    await shot('branch-detail');
    await go('branches/merge-requests');
    await page.waitForSelector('td a:has-text("Add tags")');
    await page.waitForSelector('.badge:text-is("open")');

    // The branch switcher: the table editor works on the branch until we go back to main.
    await go('branches/e2e-feature');
    await page.getByRole('button', { name: 'Work on this branch' }).click();
    await page.waitForSelector('[data-part="branch"]:has-text("Branch e2e-feature")');
    assert.equal(await page.getByLabel('Branch', { exact: true }).inputValue(), 'e2e-feature');
    await page.waitForSelector('.tx-list a:has-text("e2e_tags")');
    await shot('branch-switcher');
    await page.locator('[data-part="branch"]').getByRole('button', { name: 'Back to main' }).click();
    await page.waitForSelector('[data-part="branch"]', { state: 'detached' });
    await page.waitForSelector('.tx-list a:has-text("e2e_from_main")');
    assert.equal(await page.locator('.tx-list a', { hasText: 'e2e_tags' }).count(), 0);
    // And back again from the sidebar.
    await page.getByLabel('Branch', { exact: true }).selectOption('e2e-feature');
    await page.waitForSelector('.tx-list a:has-text("e2e_tags")');
    await page.getByLabel('Branch', { exact: true }).selectOption('main');
    await page.waitForSelector('[data-part="branch"]', { state: 'detached' });
  } finally {
    await page.evaluate(() => sessionStorage.removeItem('bauta.studio.key.branch')).catch(() => {});
    await s.branches.remove('e2e-feature').catch(() => {});
    await s.ctx.db.query(`DROP TABLE IF EXISTS public.e2e_from_main`);
  }
});

test('branches: data masking rules from a suggestion, then removed', async () => {
  await s.ctx.db.query(`CREATE TABLE public.e2e_people (id int PRIMARY KEY, contact_email text)`);
  try {
    await go('branches/masking');
    await page.waitForSelector('text=No masking rules.');
    const row = page.locator('section[aria-label="Suggested columns"] tr', {
      has: page.locator('code:text-is("public.e2e_people.contact_email")'),
    });
    await row.getByRole('button', { name: 'Mask' }).click();
    // The rules table's row, which has a Remove button: the suggestion's own row shows the same column already.
    await page
      .locator('tr', {
        has: page.locator('code:text-is("public.e2e_people.contact_email")'),
        hasText: 'Remove',
      })
      .waitFor();
    assert.deepEqual(await s.ctx.db.query(`SELECT strategy FROM bauta.branch_masks`).then((r) => r.rows), [
      { strategy: 'email' },
    ]);
    await shot('branch-masking');
    await page.getByRole('button', { name: 'Remove' }).click();
    await page.waitForSelector('text=No masking rules.');
  } finally {
    await s.ctx.db.query(`DELETE FROM bauta.branch_masks; DROP TABLE IF EXISTS public.e2e_people`);
  }
});

test('branches: functions, secrets and settings changed on a branch, compared and merged', async () => {
  const before = s.ctx.settings!.state('SITE_URL').override?.value ?? null;
  try {
    await s.branches.create('e2e-assets', { createdBy: 'e2e' });
    await go('branches/e2e-assets');
    await page.waitForSelector('[data-section=branch-assets]');
    await page.getByRole('button', { name: 'New function' }).click();
    await fillDialog({ Name: 'e2e-branch-fn' }, 'Deploy to branch');
    await page.waitForSelector('[data-branch-function="e2e-branch-fn"] .badge:text-is("changed")', {
      timeout: 60_000,
    });
    await page.getByRole('button', { name: 'New secret' }).click();
    await fillDialog({ Name: 'E2E_BRANCH_SECRET', Value: 's3cret', Description: 'from the branch' }, 'Save');
    await page.waitForSelector('[data-branch-secret="E2E_BRANCH_SECRET"] .badge:text-is("changed")');
    await page.getByRole('button', { name: 'Set a setting' }).click();
    await fillDialog({ Setting: 'SITE_URL', Value: 'https://e2e-branch.example.com' }, 'Save');
    await page.waitForSelector('[data-branch-setting="SITE_URL"] .badge:text-is("differs")');
    await page.waitForSelector('li[data-asset="function:e2e-branch-fn"]');
    await page.waitForSelector('li[data-asset="secret:E2E_BRANCH_SECRET"]');
    await page.waitForSelector('li[data-asset="setting:SITE_URL"]:has-text("e2e-branch.example.com")');
    assert.equal((await s.ctx.db.query(`SELECT 1 FROM bauta.functions WHERE name = 'e2e-branch-fn'`)).rowCount, 0);
    await shot('branch-assets');
    await page.locator('li[data-asset="function:e2e-branch-fn"]').getByRole('button', { name: 'Compare' }).click();
    await page.waitForSelector('[data-function-diff="e2e-branch-fn"] pre.diff > .add');
    await shot('branch-function-diff');
    await page.locator('dialog[open]').getByLabel('Close').click();
    await page.getByRole('button', { name: 'Merge into main' }).click();
    await page.waitForSelector('dialog[open] p:has-text("Also merged:")');
    assert.equal(await page.locator('dialog[open] label:has-text("Migration file")').count(), 0);
    await page.locator('dialog[open]').getByRole('button', { name: 'Merge' }).click();
    await page.waitForSelector('.stat:has-text("Changes on the branch") :text-is("0")', { timeout: 60_000 });
    assert.equal((await s.ctx.db.query(`SELECT 1 FROM bauta.functions WHERE name = 'e2e-branch-fn'`)).rowCount, 1);
    assert.equal(
      (await s.ctx.db.query(`SELECT 1 FROM bauta.function_secrets WHERE name = 'E2E_BRANCH_SECRET'`)).rowCount,
      1,
    );
    assert.equal(s.ctx.cfg.auth.siteUrl, 'https://e2e-branch.example.com');
  } finally {
    await s.branches.remove('e2e-assets').catch(() => {});
    await s.ctx.db.query(`DELETE FROM bauta.functions WHERE name = 'e2e-branch-fn'`);
    await s.ctx.db.query(`DELETE FROM bauta.function_secrets WHERE name = 'E2E_BRANCH_SECRET'`);
    await s.ctx.settings!.save({ SITE_URL: before }, 'e2e');
  }
});

test('integrations: the Stripe Sync Engine installs, backfills and shows webhook events', async () => {
  const { createServer } = await import('node:http');
  const { createHmac } = await import('node:crypto');
  const key = 'sk_test_' + 'e'.repeat(24);
  const whsec = 'whsec_' + 'f'.repeat(32);
  const fake = createServer((req, res) => {
    const path = new URL(req.url!, 'http://x').pathname;
    res.writeHead(req.headers.authorization === `Bearer ${key}` ? 200 : 401, { 'content-type': 'application/json' });
    if (path === '/v1/account') return res.end(JSON.stringify({ id: 'acct_e2e', object: 'account' }));
    const data =
      path === '/v1/customers'
        ? [{ id: 'cus_e2e', object: 'customer', email: 'e2e@example.com', created: 1700000000, livemode: false }]
        : [];
    res.end(JSON.stringify({ object: 'list', data, has_more: false }));
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  const before = s.ctx.cfg.stripeApiUrl;
  s.ctx.cfg.stripeApiUrl = `http://127.0.0.1:${(fake.address() as import('node:net').AddressInfo).port}`;
  try {
    await go('integrations');
    await page.locator('a.template-card', { hasText: 'Stripe Sync Engine' }).click();
    await page.waitForSelector('[data-section=stripe-sync-intro]');
    await page.getByRole('button', { name: 'Install' }).click();
    await fillDialog({ 'Stripe secret key': key, 'Webhook signing secret': whsec }, 'Install');
    await page.waitForSelector('[data-section=stripe-tables]');
    await page.waitForFunction(() => document.body.textContent?.includes('backfilled'), null, { timeout: 30_000 });
    const body = JSON.stringify({
      id: 'evt_e2e',
      type: 'customer.updated',
      created: Math.floor(Date.now() / 1000),
      data: { object: { id: 'cus_e2e', object: 'customer', email: 'e2e-new@example.com', created: 1700000000 } },
    });
    const t = Math.floor(Date.now() / 1000);
    const sig = createHmac('sha256', whsec).update(`${t}.${body}`).digest('hex');
    const res = await fetch(`${base}/stripe/v1/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${sig}` },
      body,
    });
    assert.equal(res.status, 200, await res.text());
    await page.reload();
    await page.waitForSelector('[data-section=stripe-events] code:text-is("evt_e2e")');
    await page.waitForSelector('[data-section=stripe-events] .badge:text-is("applied")');
    assert.equal(
      (await s.ctx.db.query(`SELECT email FROM stripe.customers WHERE id = 'cus_e2e'`)).rows[0].email,
      'e2e-new@example.com',
    );
    await shot('stripe-sync');
    await page.getByRole('button', { name: 'Uninstall' }).click();
    await fillDialog({ 'Also drop': true }, 'Uninstall');
    await page.locator('dialog[open]').getByRole('button', { name: 'Drop schema' }).click();
    await page.waitForSelector('[data-section=stripe-sync-intro]');
  } finally {
    s.ctx.cfg.stripeApiUrl = before;
    fake.close();
    await s.ctx.db.query(`DELETE FROM bauta.stripe_sync`);
    await s.ctx.db.query(`DROP SCHEMA IF EXISTS stripe CASCADE`);
  }
});

test('integrations: a GitHub repository gives pull requests a preview branch', async () => {
  const { createServer } = await import('node:http');
  const { createHmac } = await import('node:crypto');
  const token = 'ghp_' + 'q'.repeat(36);
  const sha = 'e'.repeat(40);
  const fake = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const p = new URL(req.url!, 'http://x').pathname;
      const send = (code: number, b: unknown, type = 'application/json') => {
        res.writeHead(code, { 'content-type': type });
        res.end(typeof b === 'string' ? b : JSON.stringify(b));
      };
      if (req.headers.authorization !== `Bearer ${token}`) return send(401, { message: 'Bad credentials' });
      if (p === '/repos/acme/e2e') return send(200, { full_name: 'acme/e2e', default_branch: 'main', private: true });
      if (p === '/repos/acme/e2e/hooks') return send(201, { id: 42 });
      if (p.startsWith('/repos/acme/e2e/statuses/')) return send(201, {});
      if (p === '/repos/acme/e2e/contents/bauta/migrations')
        return send(200, [{ name: '0001_e2e_gh.sql', path: 'bauta/migrations/0001_e2e_gh.sql', type: 'file' }]);
      if (p === '/repos/acme/e2e/contents/bauta/migrations/0001_e2e_gh.sql')
        return send(200, 'CREATE TABLE public.e2e_gh (id int PRIMARY KEY);', 'text/plain');
      if (p.startsWith('/repos/acme/e2e/hooks/')) return send(204, '');
      send(404, { message: 'Not Found' });
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  const before = s.ctx.cfg.githubApiUrl;
  s.ctx.cfg.githubApiUrl = `http://127.0.0.1:${(fake.address() as import('node:net').AddressInfo).port}`;
  try {
    await go('integrations');
    await page.locator('a.template-card', { hasText: 'GitHub' }).click();
    await page.waitForSelector('[data-section=github-intro]');
    await page.getByRole('button', { name: 'Connect repository' }).click();
    await fillDialog({ Repository: 'acme/e2e', 'GitHub token': token }, 'Connect');
    await page.waitForSelector('[data-section=github-runs]');
    await page.waitForSelector('[data-no-events]');
    const secret = (
      await (
        await fetch(`${base}/admin/v1/integrations/github/webhook-secret`, { headers: { apikey: serviceKey } })
      ).json()
    ).secret as string;
    const body = JSON.stringify({
      action: 'opened',
      number: 12,
      repository: { full_name: 'acme/e2e' },
      pull_request: {
        number: 12,
        title: 'Add the e2e table',
        head: { sha, ref: 'e2e', repo: { full_name: 'acme/e2e' } },
      },
    });
    const res = await fetch(`${base}/github/v1/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-github-delivery': 'e2e-1',
        'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      },
      body,
    });
    assert.equal(res.status, 202, await res.text());
    await page.reload();
    await page.waitForSelector('[data-section=github-runs] .badge:text-is("success")', { timeout: 60_000 });
    await page.waitForSelector('[data-section=github-previews] code:text-is("pr-12")');
    await page.waitForSelector('[data-section=github-runs] :text("applied 0001_e2e_gh.sql")');
    await shot('github-connection');
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await page.locator('dialog[open]').getByRole('button', { name: 'Disconnect' }).click();
    await page.waitForSelector('[data-section=github-intro]');
  } finally {
    s.ctx.cfg.githubApiUrl = before;
    fake.close();
    await s.branches.remove('pr-12').catch(() => {});
    await s.ctx.db.query(`DELETE FROM bauta.github_connection`);
  }
});

test('notebooks: text and SQL cells, run, and the results are kept', async () => {
  await go('notebooks');
  await page.getByRole('button', { name: 'New notebook' }).click();
  await fillDialog({ Name: 'E2E investigation' }, 'Create notebook');
  await page.waitForSelector('h1:text-is("E2E investigation")');
  await page.getByLabel('SQL cell 2').fill('select 6 * 7 as answer');
  await page.locator('[data-cell="q1"]').getByRole('button', { name: 'Run' }).click();
  await page.waitForSelector('[data-cell="q1"] td:text-is("42")');
  await page.locator('.notebook-add').getByRole('button', { name: 'Text' }).click();
  await page.getByLabel('Text cell 3').fill('## Finding\n\nThe answer is **42**.');
  await page.locator('.notebook-cell').nth(2).getByRole('button', { name: 'Done' }).click();
  await page.waitForSelector('.notebook-md h3:text-is("Finding")');
  await page.waitForSelector('[aria-live]:text-is("Saved")');
  await page.reload();
  await page.waitForSelector('[data-cell="q1"] td:text-is("42")');
  await page.waitForSelector('.notebook-md strong:text-is("42")');
  await shot('notebook');
  await go('notebooks');
  await page.waitForSelector('a.template-card:has-text("E2E investigation")');
});

test('engine: the audit log scrolls through older entries with few rows in the page; edits show at once', async () => {
  await s.ctx.db.query(
    `INSERT INTO bauta.audit_log (actor, action, target, ip, request_id, detail)
     SELECT 'service_role', 'engine.scroll', 'row/' || g, '203.0.113.9', 'req-' || g,
            CASE WHEN g = 450 THEN '{"newest": true}'::jsonb ELSE '{}'::jsonb END
     FROM generate_series(1, 450) g`,
  );
  await go('logs?action=engine.scroll');
  await page.waitForSelector('.vlist .badge:text-is("engine.scroll")');
  // 450 entries, loaded 100 at a time as the list reaches its end; only those in view are drawn.
  for (let i = 0; i < 30; i++) {
    if (await page.locator('text=End of the log for these filters.').count()) break;
    await page.locator('.vlist').evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await page.waitForTimeout(150);
  }
  await page.waitForSelector('text=450 entries shown. End of the log for these filters.');
  await page.locator('.vlist').evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await page.waitForSelector('.vlist .vlist-row[aria-posinset="450"]');
  const drawn = await page.locator('.vlist .vlist-row').count();
  assert.ok(drawn > 0 && drawn < 60, `rows in the page: ${drawn}`);

  // Details open in a panel.
  await page.locator('.vlist').evaluate((el) => el.scrollTo(0, 0));
  await page.getByRole('button', { name: 'View' }).first().click();
  await page.waitForSelector('#audit-detail pre:has-text("newest")');
  await page.locator('#audit-detail').getByRole('button', { name: 'Close' }).click();
  assert.equal(await page.locator('#audit-detail').count(), 0);

  // A saved search appears, and its deletion shows before the server answers.
  await page.getByRole('button', { name: 'Save search' }).click();
  await fillDialog({ Name: 'Engine rows' }, 'Save');
  await page.waitForSelector('.saved-search a:text-is("Engine rows")');
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await page.route('**/sentinel/v1/audit-log/filters/*', async (route) => {
    await held;
    await route.continue();
  });
  await page.getByRole('button', { name: 'Delete Engine rows' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Delete' }).click();
  await page.waitForSelector('.saved-search a:text-is("Engine rows")', { state: 'detached' });
  release();
  await page.waitForSelector('text=Saved search deleted');
  await page.unroute('**/sentinel/v1/audit-log/filters/*');

  // Leaving the page unmounts it: no engine tree is left running.
  await go('overview');
  const engineUrl = '/studio/app/engine/ui.js'; // the module the page itself loaded
  assert.equal(await page.evaluate((u) => import(u).then((m) => m.mountedCount()), engineUrl), 0);
});

test('audit log shows Studio actions; sign-out clears the key and SQL history', async () => {
  await go('logs?action=sql.execute');
  await page.waitForSelector('.badge:has-text("sql.execute")');
  await go('api');
  await page.waitForSelector('code.key');
  // Without any way to write the clipboard (plain http on a LAN address, permission refused),
  // Copy shows the text selected to copy by hand, instead of failing silently.
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    document.execCommand = () => false;
  });
  await page.getByRole('button', { name: 'Copy', exact: true }).first().click();
  await page.waitForSelector('dialog[open] textarea[aria-label="Text to copy"]');
  assert.equal(
    await page.locator('dialog[open] textarea[aria-label="Text to copy"]').inputValue(),
    await page.evaluate(() => location.origin),
  );
  await page.locator('dialog[open]').getByRole('button', { name: 'Done' }).click();
  await page.locator('.account-btn').click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await page.waitForSelector('input[name=email]');
  const stored = await page.evaluate(() => ({
    key: sessionStorage.getItem('bauta.studio.key'),
    history: localStorage.getItem('bauta.studio.sql.history'),
  }));
  assert.deepEqual(stored, { key: null, history: null });
});

test('narrow screens: the navigation drawer works from the keyboard', async () => {
  // Signs in again after the previous test signed out.
  await page.goto(`${base}/studio/`);
  await page.getByRole('button', { name: 'Use an access token or the service key' }).click();
  await page.fill('input[name=key]', serviceKey);
  await page.click('button[type=submit]');
  await page.setViewportSize({ width: 390, height: 844 });
  await go('overview');
  const menu = page.getByRole('button', { name: 'Open navigation' });
  assert.equal(await menu.getAttribute('aria-expanded'), 'false');
  // Closed: Tab never lands on the hidden sidebar's links.
  await page.focus('body');
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('Tab');
    const inSidebar = await page.evaluate(() => !!document.activeElement?.closest('#sidebar'));
    assert.equal(inSidebar, false);
  }
  await menu.click();
  assert.equal(await menu.getAttribute('aria-expanded'), 'true');
  assert.ok(await page.evaluate(() => !!document.activeElement?.closest('#sidebar')), 'focus moved into the drawer');
  await page.keyboard.press('Escape');
  assert.equal(await menu.getAttribute('aria-expanded'), 'false');
  assert.ok(await page.evaluate(() => document.activeElement?.classList.contains('menu-btn')));
  await page.setViewportSize({ width: 1360, height: 860 });
});

test('account access tokens: configure, review, masked list, rename, activity, regenerate, full-access notice', async () => {
  await go('account/~tokens');
  await page.getByRole('button', { name: 'Generate new token' }).click();
  const dlg = page.locator('dialog[open]');
  await dlg.locator('input[name=name]').fill('e2e-ci');
  // "No access" to start with; then Database read and Project write.
  await dlg.locator('[data-group=database] [data-level=read]').click();
  await dlg.locator('[data-group=project] [data-level=write]').click();
  assert.equal(await dlg.locator('input[name="sql:read"]').isChecked(), true);
  assert.equal(await dlg.locator('input[name="sql:write"]').isChecked(), false);
  assert.equal(await dlg.locator('select[name=expiry]').inputValue(), '7');
  await shot('account-tokens-configure');
  await dlg.getByRole('button', { name: 'Review' }).click();
  await dlg.locator('.review-list').waitFor();
  const review = await dlg.locator('.review-list').innerText();
  assert.match(review, /Database: read/);
  assert.match(review, /Project: write/);
  assert.match(review, /Anywhere/);
  await shot('account-tokens-review');
  await dlg.getByRole('button', { name: 'Generate token' }).click();
  const value = await page.locator('dialog[open] code[data-new-token]').innerText();
  assert.match(value, /^stp_pat_/);
  await page.locator('dialog[open]').getByRole('button', { name: 'Done' }).click();
  await page.waitForSelector(`text=${value.slice(-4)}`);
  const row = page.locator('tr', { hasText: 'e2e-ci' }).first();
  assert.ok((await row.locator('.token-mask').innerText()).endsWith(value.slice(-4)));

  // Rename from the ⋮ menu.
  await row.getByRole('button', { name: 'Actions for e2e-ci' }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.locator('dialog[open] input[name=name]').fill('e2e-ci-renamed');
  await page.locator('dialog[open]').getByRole('button', { name: 'Save' }).click();
  await page.waitForSelector('text=e2e-ci-renamed');
  const renamed = page.locator('tr', { hasText: 'e2e-ci-renamed' }).first();

  // Activity, after a request made with the token.
  await fetch(`${base}/admin/v1/overview`, { headers: { apikey: value } });
  await renamed.getByRole('button', { name: 'Actions for e2e-ci-renamed' }).click();
  await page.getByRole('menuitem', { name: 'Activity' }).click();
  await page.locator('dialog[open] .token-activity').waitFor();
  assert.match(await page.locator('dialog[open]').innerText(), /token\.update/);
  await shot('account-tokens-activity');
  await page.locator('dialog[open]').getByRole('button', { name: 'Done' }).click();

  // Regenerate with a grace period: a new value, and the old one still works for now.
  await renamed.getByRole('button', { name: 'Actions for e2e-ci-renamed' }).click();
  await page.getByRole('menuitem', { name: 'Regenerate' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Regenerate' }).click();
  const next = await page.locator('dialog[open] code[data-new-token]').innerText();
  assert.notEqual(next, value);
  await page.locator('dialog[open]').getByRole('button', { name: 'Done' }).click();
  assert.equal((await fetch(`${base}/admin/v1/overview`, { headers: { apikey: value } })).status, 200);

  // A full-access token brings a notice that can be dismissed for good.
  const full = await fetch(`${base}/admin/v1/tokens`, {
    method: 'POST',
    headers: { apikey: serviceKey, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'e2e-full', full_access: true }),
  });
  assert.equal(full.status, 201);
  await page.reload();
  await page.waitForSelector('.token-notice');
  await page.fill('input[aria-label="Filter tokens"]', 'e2e-full');
  assert.equal(await page.locator('.tokens-grid tbody tr').count(), 1);
  await shot('account-tokens-list');
  await page.locator('.token-notice').getByRole('button', { name: 'Dismiss' }).click();
  await page.reload();
  await page.waitForSelector('[data-section=access-tokens]');
  assert.equal(await page.locator('.token-notice').count(), 0);
});

/** Text below 4.5:1 against its actual background. A string: runs in the page as written. */
const CONTRAST_SCRIPT = `(() => {
  // rgb(255 255 255 / a) or color(srgb 1 1 1 / a), the form color-mix() results take.
  const parse = (c) => {
    const n = (c.match(/[\\d.]+/g) || []).map(Number);
    return c.startsWith('color(') ? [n[0] * 255, n[1] * 255, n[2] * 255, n.length > 3 ? n[3] : 1] : n;
  };
  const lum = ([r, g, b]) => {
    const f = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  // The background the text is really drawn on: translucent layers blended over what is beneath.
  const bgOf = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      const a = c.length === 4 ? c[3] : 1;
      if (a === 0) continue;
      layers.push([c[0], c[1], c[2], a]);
      if (a >= 1) break;
    }
    let out = getComputedStyle(document.body).colorScheme === 'dark' ? [0, 0, 0] : [255, 255, 255];
    if (layers.length && layers[layers.length - 1][3] >= 1) out = layers.pop().slice(0, 3);
    for (const [r, g, b, a] of layers.reverse()) out = [r * a + out[0] * (1 - a), g * a + out[1] * (1 - a), b * a + out[2] * (1 - a)];
    return out;
  };
  const out = [];
  for (const el of document.querySelectorAll('#app *')) {
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    if (el.closest('[hidden], .sr-only, [inert], button:disabled, .badge, code, pre')) continue;
    const cs = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    if (cs.visibility === 'hidden' || !box.width || !box.height) continue;
    const fg = parse(cs.color);
    if (fg.length === 4 && fg[3] < 1) continue;
    const a = lum(fg), b = lum(bgOf(el));
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < 4.5) out.push(ratio.toFixed(2) + ' "' + el.textContent.trim().slice(0, 24) + '" ' + cs.color);
  }
  return out;
})()`;

test(
  'postgres major upgrade: check, copy to a newer server, follow the log',
  { skip: !process.env.TEST_UPGRADE_TARGET_URL },
  async () => {
    const target = new URL(process.env.TEST_UPGRADE_TARGET_URL!);
    target.pathname = '/bauta_up_studio';
    const admin = new pg.Client({ connectionString: process.env.TEST_UPGRADE_TARGET_URL });
    await admin.connect();
    const leftover = await admin.query<{ datname: string }>(
      `SELECT datname FROM pg_database WHERE datname = 'bauta_up_studio' OR datname LIKE 'bauta_test_studio%'`,
    );
    for (const { datname } of leftover.rows) await admin.query(`DROP DATABASE "${datname}" WITH (FORCE)`);
    await admin.query('CREATE DATABASE bauta_up_studio');
    await admin.end();
    // The copy needs client tools at least as new as the target.
    const bin = s.ctx.cfg.backups.pgBinDir;
    s.ctx.cfg.backups.pgBinDir = process.env.TEST_UPGRADE_BIN_DIR ?? '/usr/lib/postgresql/17/bin';
    try {
      await go('settings/~database');
      const card = page.locator('[data-card="pg-version"]');
      await card.getByRole('button', { name: 'Upgrade…' }).click();
      const dlg = page.locator('dialog[open]');
      await dlg.locator('input[name=target_url]').fill(target.toString());
      await dlg.getByRole('button', { name: 'Check' }).click();
      await dlg.locator('.check-list').waitFor();
      await dlg.getByRole('button', { name: 'Start upgrade' }).and(page.locator(':enabled')).waitFor();
      await shot('settings-database-pg-upgrade-check');
      // Writable during the copy, so the tests after this one are not affected.
      await dlg.locator('input[name=read_only]').uncheck();
      await dlg.getByRole('button', { name: 'Start upgrade' }).click();
      const log = page.locator('pre[data-upgrade-log]');
      await page.locator('dialog[open] [data-status="succeeded"]').waitFor({ timeout: 120_000 });
      await log.getByText('all equal').first().waitFor();
      await shot('settings-database-pg-upgrade-log');
      await page.locator('dialog[open]').getByRole('button', { name: 'Done' }).click();
      await card.locator('[data-status="succeeded"]').first().waitFor();
    } finally {
      s.ctx.cfg.backups.pgBinDir = bin;
    }
  },
);

test('text contrast is at least 4.5:1 (WCAG AA), in light and dark themes', async () => {
  // Signs in again after earlier tests signed out.
  await page.goto(`${base}/studio/`);
  if (await page.locator('input[name=key]').count()) {
    await page.getByRole('button', { name: 'Use an access token or the service key' }).click();
    await page.fill('input[name=key]', serviceKey);
    await page.click('button[type=submit]');
  }
  const low: string[] = [];
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.reload(); // no colour transitions half-way when measuring
    for (const route of [
      'overview',
      'tables/projects',
      'sql',
      'auth',
      'storage',
      'security',
      'logs',
      'connect',
      'topology',
      'deployments',
      'observability',
      'organisation',
    ]) {
      await go(route);
      const found = (await page.evaluate(CONTRAST_SCRIPT)) as string[];
      low.push(...found.map((f) => `${scheme} ${route}: ${f}`));
    }
  }
  await page.emulateMedia({ colorScheme: 'light' });
  assert.deepEqual([...new Set(low)], []);
});

/** Visible elements that run past the right edge of the screen (outside any scroll container). */
const OVERFLOW_SCRIPT = `(() => {
  const w = document.documentElement.clientWidth;
  const out = [];
  for (const el of document.querySelectorAll('#content *')) {
    const r = el.getBoundingClientRect();
    if (!r.width || r.right <= w + 1) continue;
    let scrolls = false;
    for (let p = el.parentElement; p && p.id !== 'content'; p = p.parentElement) {
      const o = getComputedStyle(p).overflowX;
      if (o === 'auto' || o === 'scroll') { scrolls = true; break; }
    }
    if (scrolls || el.closest('[hidden], .sr-only, dialog:not([open])')) continue;
    out.push(el.tagName.toLowerCase() + '.' + String(el.className).split(' ')[0] + ' right=' + Math.round(r.right) + ' "' + (el.textContent || '').trim().slice(0, 30) + '"');
  }
  return out;
})()`;

test('narrow screens: no page runs past the right edge at 390px', async () => {
  await page.goto(`${base}/studio/`);
  if (await page.locator('input[name=key]').count()) {
    await page.getByRole('button', { name: 'Use an access token or the service key' }).click();
    await page.fill('input[name=key]', serviceKey);
    await page.click('button[type=submit]');
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const wide: string[] = [];
  for (const route of [
    'overview',
    'connect',
    'storage',
    'storage/~s3',
    'storage/~policies',
    'realtime/policies',
    'settings/~general',
    'settings/~database',
    'backups',
    'security',
    'logs',
    'api',
    'auth',
    'functions',
    'webhooks',
    'settings/~team',
    'access',
    'topology',
    'deployments',
    'observability',
    'mcp',
    'projects',
    'organisation',
    'functions/greet?tab=settings',
  ]) {
    await go(route);
    const found = (await page.evaluate(OVERFLOW_SCRIPT)) as string[];
    // Report the outermost element only (its children overflow with it).
    wide.push(...found.slice(0, 3).map((f) => `${route}: ${f}`));
  }
  await page.setViewportSize({ width: 1360, height: 860 });
  assert.deepEqual(wide, []);
});

test('deep links open the "new" forms, a hook, a template and a bundled document', async () => {
  // ?new=true (and #/tables/~new) open the form once, then leave the address without the flag.
  const forms: [string, string][] = [
    ['tables/~new', 'New table'],
    ['database/~indexes?new=true', 'New index'],
    ['database/~functions?new=true', 'New function'],
    ['database/~types?new=true', 'New enum'],
    ['database/~triggers?new=true', 'New trigger'],
    ['database/~roles?new=true', 'New role'],
    ['database/~policies?new=true', 'New policy'],
    ['auth?new=true', 'Create user'],
    ['auth/~oauth-apps?new=true', 'New OAuth app'],
    ['auth/~hooks?new=true', 'Add a hook'],
    ['storage?new=true', 'New bucket'],
    ['webhooks?new=true', 'New webhook'],
    ['api/~events?new=true', 'New event webhook'],
  ];
  // A trigger needs a trigger function to run.
  await s.ctx.db.query(`CREATE OR REPLACE FUNCTION public.e2e_touch() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`);
  for (const [route, title] of forms) {
    await go(route);
    const dlg = page.locator('dialog[open]');
    await dlg.locator('h2', { hasText: title }).waitFor();
    if (route.includes('?')) assert.doesNotMatch(page.url(), /new=true/, route);
    await dlg.getByRole('button', { name: 'Cancel' }).first().click();
    await page.waitForSelector('dialog[open]', { state: 'detached' });
  }

  // The command palette has a "New …" entry for each of them.
  await go('overview');
  await page.keyboard.press('Control+k');
  await page.waitForSelector('dialog.cmdk[open]');
  await page.waitForTimeout(300);
  await page.keyboard.type('New index');
  await page.keyboard.press('Enter');
  await page.locator('dialog[open] h2', { hasText: 'New index' }).waitFor();
  assert.match(page.url(), /#\/database\/~indexes$/);
  await page.locator('dialog[open]').getByRole('button', { name: 'Cancel' }).click();

  // An email template by kind.
  await go('auth/~templates?kind=recovery');
  await page.waitForSelector('a.chip.active:has-text("Reset password")');
  assert.match(await page.locator('input[aria-label="Subject"]').inputValue(), /\S/);

  // The hook picker: ?hook= opens one hook; a Postgres function saves the setting at once.
  await s.ctx.db.query(`CREATE OR REPLACE FUNCTION public.e2e_sms_hook(event jsonb) RETURNS jsonb
    LANGUAGE sql AS $$ SELECT '{}'::jsonb $$`);
  await go('auth/~hooks?hook=send_sms');
  await page.locator('dialog[open] h2', { hasText: 'Send SMS' }).waitFor();
  await fillDialog({ Run: 'Postgres function' }, 'Next');
  await fillDialog({ 'Function (schema.name': 'public.e2e_sms_hook' }, 'Save hook');
  await page.waitForSelector('tr[data-hook="send_sms"] code:text-is("public.e2e_sms_hook")');
  assert.equal(s.ctx.cfg.auth.hooks.sendSms, 'public.e2e_sms_hook');
  await page.locator('tr[data-hook="send_sms"]').getByRole('button', { name: 'Turn off' }).click();
  await page.waitForSelector('tr[data-hook="send_sms"] .badge:text-is("off")');
  assert.equal(s.ctx.cfg.auth.hooks.sendSms, undefined);
  // Its SQL template opens in the SQL editor.
  await page.locator('tr[data-hook="send_sms"]').getByRole('link', { name: 'SQL template' }).click();
  await page.waitForFunction(() =>
    /public\.send_sms_hook/.test(
      (document.querySelector('textarea.sql-editor') as HTMLTextAreaElement | null)?.value ?? '',
    ),
  );
  assert.doesNotMatch(page.url(), /template=/);

  // The licence, served by this installation.
  await go('licence?doc=licence');
  await page.waitForSelector('dialog[open][data-document], dialog[open] [data-document="licence"]');
  const text = await page.locator('dialog[open] pre.document-text').textContent();
  assert.equal(text, readFileSync(new URL('../../LICENSE', import.meta.url), 'utf8'));
  await page.locator('dialog[open] footer').getByRole('button', { name: 'Close' }).click();
});

test('functions: plain variables are added, shown in clear, edited and deleted (M6.12)', async () => {
  await go('functions');
  await page.getByRole('button', { name: 'Add variable' }).click();
  await fillDialog({ Name: 'APP_REGION', Value: 'eu-north', Description: 'Where we run' }, 'Save');
  const table = page.getByRole('table', { name: 'Variables' });
  await table.locator('tr', { hasText: 'APP_REGION' }).getByText('eu-north').waitFor();
  await page.getByRole('button', { name: 'Edit variable APP_REGION' }).click();
  await fillDialog({ Value: 'us-east' }, 'Save');
  await table.locator('tr', { hasText: 'APP_REGION' }).getByText('us-east').waitFor();
  assert.equal(
    (await s.ctx.db.query(`SELECT value FROM bauta.function_variables WHERE name = 'APP_REGION'`)).rows[0].value,
    'us-east',
  );
  await page.getByRole('button', { name: 'Delete variable APP_REGION' }).click();
  await page
    .locator('dialog[open]')
    .getByRole('button', { name: /Delete|OK|Confirm/ })
    .click();
  await page.getByText('No variables.').waitFor();
});

test('access: SCIM provisioning token and group → role mappings', async () => {
  await go('access');
  const section = page.locator('[data-section=scim]');
  await section.getByRole('button', { name: 'New SCIM token' }).click();
  await fillDialog({ Name: 'Okta e2e', Provisions: 'members' }, 'Create token');
  const token = (await page.locator('dialog[open] [data-scim-token]').innerText()).trim();
  assert.match(token, /^bauta_scim_/);
  await page.locator('dialog[open]').getByRole('button', { name: 'Done' }).click();
  await section.locator('[data-scim-tokens] td', { hasText: 'Okta e2e' }).waitFor();
  // The token works against the members base.
  const res = await fetch(`${base}/admin/scim/v2/Users`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  await section.getByRole('button', { name: 'Edit mappings' }).click();
  await page.locator('dialog[open] textarea').fill('Engineers, developer, 10\n*, read_only');
  await page.locator('dialog[open]').getByRole('button', { name: 'Save mappings' }).click();
  await section.locator('[data-scim-mappings] td', { hasText: 'Engineers' }).waitFor();
  await section.locator('[data-scim-mappings] td', { hasText: 'Everyone else (*)' }).waitFor();
  await shot('access-scim');
  await section.getByRole('button', { name: 'Revoke Okta e2e' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: 'Revoke' }).click();
  await section.getByText('No SCIM tokens yet.').waitFor();
});
