/**
 * Passkeys in a real browser: Chromium's virtual authenticator (the same
 * WebAuthn stack as Touch ID / Windows Hello, minus the hardware) creating and
 * using a passkey through the @stopalava/client library.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import type { Server } from '../../src/server.js';
import { freshServer } from '../integration/helpers.js';

let s: Server;
let browser: Browser;
let page: Page;
let origin: string;

before(async () => {
  s = await freshServer('stopalava_test_passkeys_e2e');
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  const port = (s.app.server.address() as { port: number }).port;
  origin = `http://localhost:${port}`;
  // Passkeys are bound to a domain; browsers allow plain http only on localhost.
  Object.assign(s.ctx.cfg.auth.passkeys, { rpId: 'localhost', rpName: 'Stopalava test', origins: [origin] });

  const bundle = await build({
    entryPoints: ['packages/client/src/index.ts'],
    bundle: true,
    format: 'iife',
    globalName: 'Stopalava',
    write: false,
    target: 'es2022',
  });
  const anon = await s.ctx.jwt.anonKey;
  browser = await chromium.launch();
  page = await browser.newPage();
  // The demo app lives on the API's own origin (so it's same-origin and on the passkey domain).
  await page.route(`${origin}/demo/**`, (route) =>
    route.fulfill(
      route.request().url().endsWith('client.js')
        ? { contentType: 'text/javascript', body: bundle.outputFiles[0].text }
        : {
            contentType: 'text/html',
            body: `<!doctype html><script src="/demo/client.js"></script>
                   <script>window.db = Stopalava.createClient(${JSON.stringify(origin)}, ${JSON.stringify(anon)});</script>`,
          },
    ),
  );
  await page.goto(`${origin}/demo/`);

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
});

after(async () => {
  await browser?.close();
  await s?.close();
});

test('a real browser creates a passkey and signs in with it', async () => {
  const out = await page.evaluate(async () => {
    const db = (window as any).db;
    const up = await db.auth.signUp({ email: 'browser@example.com', password: 'correct horse battery staple' });
    if (up.error) return { step: 'signup', error: up.error.message };
    const reg = await db.auth.passkeys.register({ friendlyName: 'This browser' });
    if (reg.error) return { step: 'register', error: reg.error.message };
    await db.auth.signOut();
    const signedIn = await db.auth.signInWithPasskey();
    if (signedIn.error) return { step: 'sign in', error: signedIn.error.message };
    const claims = JSON.parse(atob(signedIn.data.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return { passkey: reg.data, email: claims.email, aal: claims.aal, method: claims.amr.at(-1).method };
  });
  if ((out as { error?: string }).error) {
    await s.ctx.sentinel.flush();
    const ev = await s.ctx.db.query(`SELECT kind, detail FROM sentinel.events WHERE category = 'passkey'`);
    assert.fail(`${JSON.stringify(out)} ${JSON.stringify(ev.rows)}`);
  }
  assert.equal(out.email, 'browser@example.com');
  assert.equal(out.aal, 'aal2');
  assert.equal(out.method, 'passkey');
  assert.equal(out.passkey.friendly_name, 'This browser');

  const stored = await s.ctx.db.query(`SELECT counter, transports FROM auth.passkeys`);
  assert.equal(stored.rowCount, 1);
});
