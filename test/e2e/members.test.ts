/**
 * Browser test for team members: invite in Studio, accept the invitation, sign in with email,
 * set up two-factor authentication, and sign in again with a code.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, type Browser, type Page } from 'playwright';
import type { Server } from '../../src/server.js';
import { base32Decode, currentStep, totp } from '../../src/auth/mfa.js';
import { freshServer } from '../integration/helpers.js';

let s: Server;
let base: string;
let browser: Browser;
let page: Page;
const problems: string[] = [];
const SHOTS = process.env.STUDIO_SCREENSHOTS;
const PASSWORD = 'Correct-Horse-Battery-77';

before(async () => {
  s = await freshServer('bauta_test_members_e2e');
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  process.env.API_EXTERNAL_URL = base;
  s.ctx.cfg.auth.externalUrl = base;
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1 });
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of 40[03]/.test(m.text())) problems.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
});

after(async () => {
  delete process.env.API_EXTERNAL_URL;
  await browser?.close();
  await s?.close();
  assert.deepEqual(problems, [], 'browser reported problems');
});

async function emailSignIn(email: string) {
  await page.goto(`${base}/studio/`);
  await page.fill('input[name=email]', email);
  await page.fill('input[name=password]', PASSWORD);
  await page.click('button[type=submit]');
}

test('invite, accept, sign in by email, set up 2FA, sign in with a code', async () => {
  // The first owner is invited with the service key.
  await page.goto(`${base}/studio/`);
  await page.getByRole('button', { name: 'Use an access token or the service key' }).click();
  await page.fill('input[name=key]', await s.ctx.jwt.serviceKey);
  await page.click('button[type=submit]');
  await page.click('.rail a[data-module=settings]');
  await page.click('#context a[data-nav=access]');
  await page.getByRole('button', { name: 'Invite member' }).click();
  const dlg = page.locator('dialog[open]');
  await dlg.locator('input[name=email]').fill('grace@example.com');
  await dlg.locator('select[name=role]').selectOption('owner');
  await dlg.getByRole('button', { name: 'Invite' }).click();
  const link = (await page.locator('dialog[open] code.key').textContent())!.trim();
  assert.match(link, /#\/accept\?token=stp_inv_/);
  await page.locator('dialog[open]').getByRole('button', { name: 'Done' }).click();
  await page.waitForSelector('td:has-text("grace@example.com")');
  await page.locator('.account-btn').click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();

  // Accept the invitation.
  await page.goto(link);
  await page.waitForSelector('h2:has-text("Join the project")');
  await page.fill('input[name=name]', 'Grace');
  await page.fill('input[name=password]', PASSWORD);
  await page.fill('input[name=password2]', PASSWORD);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/members-accept.png` });
  await page.click('button[type=submit]');
  await page.waitForSelector('text=Welcome! Sign in with your new password.');
  await page.fill('input[name=password]', PASSWORD);
  await page.click('button[type=submit]');
  await page.waitForSelector('.account-btn:has-text("Grace"):has-text("owner")');

  // Set up two-factor authentication from the account page.
  await page.locator('.account-btn').click();
  await page.getByRole('menuitem', { name: 'Your account' }).click();
  await page.waitForSelector('h1:has-text("Account")');
  await page.getByRole('button', { name: 'Set up two-factor authentication…' }).click();
  const secret = (await page.locator('[data-secret]').textContent())!.replace(/\s/g, '');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/members-mfa-setup.png` });
  await page.fill('input[name=code]', totp(base32Decode(secret), currentStep()));
  await page.click('button[type=submit]');
  await page.waitForSelector('.sidebar');

  // Sign out (ends the session on the server) and back in: now with a code.
  await page.locator('.account-btn').click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  // Signing out ends the session on the server too.
  for (let i = 0; ; i++) {
    const live = await s.ctx.db.query(
      `SELECT count(*)::int AS n FROM bauta.admin_sessions WHERE revoked_at IS NULL AND NOT mfa_pending`,
    );
    if (live.rows[0].n === 0) break;
    assert.ok(i < 50, 'signing out ends the session');
    await new Promise((r) => setTimeout(r, 100));
  }
  await emailSignIn('grace@example.com');
  await page.waitForSelector('text=Enter the 6-digit code');
  await page.fill('input[name=code]', '000000');
  await page.click('button[type=submit]');
  await page.waitForSelector('.error:has-text("not valid")');
  await page.fill('input[name=code]', totp(base32Decode(secret), currentStep() + 1));
  await page.click('button[type=submit]');
  await page.waitForSelector('.account-btn:has-text("Grace"):has-text("owner")');
  await page.click('.rail a[data-module=settings]');
  await page.click('#context a[data-nav=access]');
  await page.waitForSelector('td:has-text("Grace")');
  await page.waitForSelector('td .badge.good:has-text("on")');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/members.png` });
  const audit = await s.ctx.db.query(
    `SELECT action, actor FROM bauta.audit_log WHERE action LIKE 'member.%' ORDER BY at`,
  );
  assert.deepEqual(
    audit.rows.map((r) => r.action),
    ['member.invite', 'member.join', 'member.mfa_enabled', 'member.sign_in'],
  );
});

test('team access: own profile and activity, team settings, OAuth apps, and approving bauta login', async () => {
  // Rename from the account page; the change is in your own activity.
  await page.locator('.account-btn').click();
  await page.getByRole('menuitem', { name: 'Your account' }).click();
  await page.locator('[data-card=profile] button:has-text("Edit")').click();
  await page.locator('dialog[open] input[name=name]').fill('Grace Hopper');
  await page.locator('dialog[open] button[type=submit]').click();
  await page.waitForSelector('[data-card=profile] [data-name]:has-text("Grace Hopper")');
  await page.waitForSelector('.account-btn:has-text("Grace Hopper")');
  await page.waitForSelector('[data-card=preferences] select');
  await page.getByRole('link', { name: 'Your activity' }).click();
  await page.waitForSelector('table[data-activity] tr[data-action="member.profile_updated"]');
  await page.waitForSelector('table[data-activity] tr[data-action="member.mfa_enabled"]');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/account-activity.png` });

  // Team access settings: who lacks two-factor, and single sign-on.
  await page.goto(`${base}/studio/#/settings/~team`);
  await page.waitForSelector('[data-card=team-mfa]');
  await page.waitForSelector('[data-card=team-sso]');
  await page.waitForSelector('[data-mfa-all]');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/settings-team.png`, fullPage: true });

  // Register an OAuth app: the secret is shown once.
  await page.click('.rail a[data-module=settings]');
  await page.click('#context a[data-nav=access]');
  await page.waitForSelector('[data-section=oauth-apps]');
  await page.getByRole('button', { name: 'Register app' }).click();
  const dlg = page.locator('dialog[open]');
  await dlg.locator('input[name=name]').fill('Ops dashboard');
  await dlg.locator('textarea[name=redirect_uris]').fill('https://ops.example.com/cb');
  await dlg.locator('input[name="logs:read"]').check();
  await dlg.getByRole('button', { name: 'Register' }).click();
  const secret = (await page.locator('[data-client-secret]').textContent())!.trim();
  assert.match(secret, /^stp_cs_/);
  await page.locator('dialog[open]').getByRole('button', { name: 'Done' }).click();
  await page.waitForSelector('table[data-oauth-apps] tr[data-app]:has-text("Ops dashboard")');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/oauth-apps.png`, fullPage: true });

  // bauta login: the CLI asks for a code, Grace approves it in Studio.
  const device = await (await fetch(`${base}/admin/v1/cli/device`, { method: 'POST' })).json();
  await page.goto(device.verification_uri_complete);
  await page.waitForSelector(`[data-cli-request="${device.user_code}"]`);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/cli-login.png` });
  await page.locator('[data-decide]:has-text("Approve")').click();
  await page.waitForSelector('[data-cli-approved]');
  await s.ctx.db.query(`UPDATE bauta.cli_device_codes SET polled_at = NULL`);
  const got = await fetch(`${base}/admin/v1/cli/device/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ device_code: device.device_code }),
  });
  assert.equal(got.status, 200);
  assert.equal((await got.json()).member, 'grace@example.com');
});

test('keyboard shortcuts follow the member; a leaked secret key is shown and rotated', async () => {
  // Turn the theme shortcut off and move the command menu to other keys.
  await page.goto(`${base}/studio/#/account/~shortcuts`);
  await page.waitForSelector('table[data-shortcuts] tr[data-shortcut=palette]');
  await page.locator('tr[data-shortcut=theme] input[type=checkbox]').uncheck();
  await page.waitForSelector('tr[data-shortcut=theme] td:has-text("Off")');
  await page.locator('tr[data-shortcut=palette] button:has-text("Change keys")').click();
  const rec = page.locator('dialog[open] input');
  await rec.focus();
  await page.keyboard.press('Control+Shift+P');
  await page.waitForSelector('dialog[open] [data-recorded]:has-text("P")');
  await page.locator('dialog[open] button:has-text("Save")').click();
  await page.waitForSelector('tr[data-shortcut=palette] button:has-text("Reset to")');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/account-shortcuts.png`, fullPage: true });

  const stored = await s.ctx.db.query(`SELECT preferences FROM bauta.admin_members WHERE email = 'grace@example.com'`);
  assert.deepEqual(stored.rows[0].preferences, { shortcuts: { theme: false, palette: 'mod+shift+p' } });

  // The new keys open the command menu; the old ones no longer do.
  await page.locator('main h1').click();
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(150);
  assert.equal(await page.locator('dialog.cmdk[open]').count(), 0, 'Ctrl+K is no longer bound');
  await page.keyboard.press('Control+Shift+P');
  await page.waitForSelector('dialog.cmdk[open]');
  await page.keyboard.press('Escape');

  // Kept on the account: a fresh page load picks them up from the server.
  await page.evaluate(() => localStorage.removeItem('bauta.shortcuts'));
  await page.reload();
  await page.waitForSelector('table[data-shortcuts] tr[data-shortcut=theme] td:has-text("Off")');
  await page.locator('tr[data-shortcut=palette] button:has-text("Reset to")').click();
  await page.waitForSelector('tr[data-shortcut=palette]:not(:has(button:has-text("Reset to")))');

  // The theme is kept on the account too: another browser (here, cleared storage) picks it up.
  await page.goto(`${base}/studio/#/account`);
  await page.locator('select[name=theme]').selectOption('dark');
  await page.waitForSelector('text=Theme saved on your account');
  const withTheme = await s.ctx.db.query(
    `SELECT preferences FROM bauta.admin_members WHERE email = 'grace@example.com'`,
  );
  assert.equal(withTheme.rows[0].preferences.theme, 'dark');
  await page.evaluate(() => localStorage.removeItem('bauta.studio.prefs'));
  await page.reload();
  await page.waitForSelector('select[name=theme]');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  assert.equal(await page.locator('select[name=theme]').inputValue(), 'dark');
  await page.locator('select[name=theme]').selectOption('system');
  await page.waitForSelector('text=Theme saved on your account');

  // A secret key sent from another site's page is marked leaked; rotating it revokes it.
  const service = await s.ctx.jwt.serviceKey;
  const made = await (
    await fetch(`${base}/admin/v1/api-keys`, {
      method: 'POST',
      headers: { apikey: service, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'secret', name: 'worker' }),
    })
  ).json();
  const refused = await fetch(`${base}/rest/v1/`, { headers: { apikey: made.secret, origin: 'https://shop.example' } });
  assert.equal(refused.status, 401);
  for (let i = 0; i < 50; i++) {
    const r = await s.ctx.db.query(`SELECT leaked_at FROM bauta.api_keys WHERE id = $1`, [made.id]);
    if (r.rows[0].leaked_at) break;
    await new Promise((ok) => setTimeout(ok, 20));
  }
  await page.goto(`${base}/studio/#/api/~keys`);
  await page.waitForSelector(`[data-leaked="${made.id}"]:has-text("shop.example")`);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/api-keys-leaked.png`, fullPage: true });
  await page.locator(`tr:has([data-leaked="${made.id}"]) button:has-text("Rotate")`).click();
  await page.locator('dialog[open] input[name=revoke_old]').check();
  await page.locator('dialog[open] button[type=submit]').click();
  const fresh = (await page.locator('dialog[open] code.key').textContent())!.trim();
  assert.match(fresh, /^bauta_secret_/);
  await page.locator('dialog[open]').getByRole('button', { name: 'Done' }).click();
  await page.waitForSelector(`[data-leaked="${made.id}"]`, { state: 'detached' });
  assert.equal((await fetch(`${base}/rest/v1/`, { headers: { apikey: made.secret } })).status, 401);
  assert.equal((await fetch(`${base}/rest/v1/`, { headers: { apikey: fresh } })).status, 200);
});
