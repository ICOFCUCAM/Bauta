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
  s = await freshServer('stopalava_test_members_e2e');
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
  await page.click('a[data-nav=access]');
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
      `SELECT count(*)::int AS n FROM stopalava.admin_sessions WHERE revoked_at IS NULL AND NOT mfa_pending`,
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
  await page.click('a[data-nav=access]');
  await page.waitForSelector('td:has-text("Grace")');
  await page.waitForSelector('td .badge.good:has-text("on")');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/members.png` });
  const audit = await s.ctx.db.query(
    `SELECT action, actor FROM stopalava.audit_log WHERE action LIKE 'member.%' ORDER BY at`,
  );
  assert.deepEqual(
    audit.rows.map((r) => r.action),
    ['member.invite', 'member.join', 'member.mfa_enabled', 'member.sign_in'],
  );
});
