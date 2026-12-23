import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from '../../src/server.js';
import { generateSigningKey, signLicence, type LicencePayload } from '../../src/licensing/format.js';
import { trustKeyForTests } from '../../src/licensing/keys.js';
import { runServerCommand } from '../../src/ops/commands.js';
import { freshServer, newIp } from './helpers.js';

/** Licensing (BEFORE-STRIPE L1, L2, L7): activation, permissions, renewal, removal, history, commands. */
let s: Server;
let service: string;
const key = generateSigningKey();
trustKeyForTests('test-int', key.publicKey);
const DAY = 86_400_000;

const call = (method: string, url: string, apikey: string, payload?: object) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: { apikey }, remoteAddress: newIp() });

function licence(installation: string, over: Partial<LicencePayload> = {}) {
  const now = Date.now();
  return signLicence(
    {
      v: 1,
      kid: 'test-int',
      id: 'lic_integration1',
      licensee: 'Acme Ltd',
      plan: 'professional',
      edition: 'self-hosted',
      installations: [installation],
      entitlements: { production_installations: 1, projects: 5, studio_members: null, features: ['advanced_sentinel'] },
      issued_at: new Date(now - DAY).toISOString(),
      starts_at: new Date(now - DAY).toISOString(),
      expires_at: new Date(now + 200 * DAY).toISOString(),
      grace_days: 30,
      ...over,
    },
    key.privateKeyPem,
  );
}

before(async () => {
  s = await freshServer('bauta_test_licence');
  service = await s.ctx.jwt.serviceKey;
});
after(async () => {
  await s?.close();
});

test('a fresh installation has an identity and reports itself unlicensed', async () => {
  const r = await call('GET', '/admin/v1/licence', service);
  assert.equal(r.statusCode, 200, r.body);
  const body = r.json();
  assert.match(body.installation_id, /^[0-9a-f-]{36}$/);
  assert.equal(body.state, 'unlicensed');
  assert.equal(body.licence, null);
  // The identity is stable.
  assert.equal((await call('GET', '/admin/v1/licence', service)).json().installation_id, body.installation_id);
});

test('activate, renew and remove a licence; billing can read but not change it', async () => {
  const id = (await call('GET', '/admin/v1/licence', service)).json().installation_id;
  const billing = (await call('POST', '/admin/v1/tokens', service, { name: 'finance', role: 'billing' })).json().token;
  assert.equal((await call('GET', '/admin/v1/licence', billing)).statusCode, 200);
  assert.equal((await call('PUT', '/admin/v1/licence', billing, { licence: licence(id) })).statusCode, 403);

  // Bound to another installation: refused, with this installation's id in the message.
  const wrong = await call('PUT', '/admin/v1/licence', service, {
    licence: licence('5d0c2b41-77b1-4d39-9c43-1f9a3e8a0b12'),
  });
  assert.equal(wrong.statusCode, 400);
  assert.equal(wrong.json().error, 'wrong_installation');
  assert.match(wrong.json().message, new RegExp(id));
  // Damaged text.
  assert.equal((await call('PUT', '/admin/v1/licence', service, { licence: 'nonsense' })).json().error, 'malformed');

  const ok = await call('PUT', '/admin/v1/licence', service, { licence: licence(id) });
  assert.equal(ok.statusCode, 200, ok.body);
  const r = ok.json();
  assert.equal(r.state, 'active');
  assert.equal(r.licensed, true);
  assert.equal(r.updates_authorised, true);
  assert.equal(r.licence.plan, 'professional');
  assert.equal(r.licence.entitlements.projects, 5);

  // Renewal with a new licence replaces the active one.
  const renewed = await call('PUT', '/admin/v1/licence', service, {
    licence: licence(id, { id: 'lic_integration2', expires_at: new Date(Date.now() + 20 * DAY).toISOString() }),
  });
  assert.equal(renewed.json().licence.id, 'lic_integration2');
  assert.equal(renewed.json().state, 'expiring');
  const active = await s.ctx.db.query(`SELECT id FROM bauta.licences WHERE deactivated_at IS NULL`);
  assert.deepEqual(active.rows, [{ id: 'lic_integration2' }]);

  const removed = await call('DELETE', '/admin/v1/licence', service);
  assert.equal(removed.statusCode, 200);
  assert.equal(removed.json().state, 'unlicensed');
  assert.equal((await call('DELETE', '/admin/v1/licence', service)).statusCode, 404);

  const events = (await call('GET', '/admin/v1/licence/events', billing)).json();
  assert.deepEqual(
    events.map((e: { action: string }) => e.action),
    ['deactivated', 'renewed', 'activated'],
  );
  const audit = await s.ctx.db.query(`SELECT action FROM bauta.audit_log WHERE action LIKE 'licence.%' ORDER BY id`);
  assert.deepEqual(
    audit.rows.map((x) => x.action),
    ['licence.activate', 'licence.activate', 'licence.deactivate'],
  );
});

test('an expired licence is reported once in the history and never stops the server', async () => {
  const id = (await call('GET', '/admin/v1/licence', service)).json().installation_id;
  const old = licence(id, {
    id: 'lic_integration3',
    starts_at: new Date(Date.now() - 400 * DAY).toISOString(),
    expires_at: new Date(Date.now() - 60 * DAY).toISOString(),
  });
  const r = (await call('PUT', '/admin/v1/licence', service, { licence: old })).json();
  assert.equal(r.state, 'expired');
  assert.equal(r.updates_authorised, false);
  await s.licences.tick();
  await s.licences.tick();
  const n = await s.ctx.db.query(
    `SELECT count(*)::int AS n FROM bauta.licence_events WHERE licence_id = 'lic_integration3' AND action = 'expired'`,
  );
  assert.equal(n.rows[0].n, 1);
  // Everything else keeps working.
  assert.equal((await call('GET', '/admin/v1/overview', service)).statusCode, 200);
});

test('a database copied to another installation identity reports unlicensed', async () => {
  const id = (await call('GET', '/admin/v1/licence', service)).json().installation_id;
  await call('PUT', '/admin/v1/licence', service, { licence: licence(id, { id: 'lic_integration4' }) });
  await s.ctx.db.query(`UPDATE bauta.installation SET installation_id = gen_random_uuid()`);
  const r = (await call('GET', '/admin/v1/licence', service)).json();
  assert.equal(r.state, 'unlicensed');
  assert.notEqual(r.installation_id, id);
});

test('server commands: installation id, activate from a file, status, deactivate (offline)', async () => {
  const lines: string[] = [];
  const io = { out: (x: string) => lines.push(x), err: (x: string) => lines.push(`ERR ${x}`) };
  const env = { ...process.env };
  process.env.DATABASE_URL = s.ctx.cfg.databaseUrl;
  process.env.BAUTA_JWT_SECRET = s.ctx.cfg.jwtSecret;
  try {
    assert.equal(await runServerCommand('licence', ['installation-id'], io), 0);
    const id = lines.pop()!;
    assert.match(id, /^[0-9a-f-]{36}$/);
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'lic-')), 'licence.txt');
    writeFileSync(file, licence(id, { id: 'lic_integration5', plan: 'business' }));
    assert.equal(await runServerCommand('licence', ['activate', file], io), 0);
    assert.ok(
      lines.some((l) => /lic_integration5 \(business, self-hosted\) for Acme Ltd/.test(l)),
      lines.join('\n'),
    );
    lines.length = 0;
    assert.equal(await runServerCommand('licence', ['status'], io), 0);
    assert.ok(
      lines.some((l) => /Status:\s+active/.test(l)),
      lines.join('\n'),
    );
    assert.equal(await runServerCommand('licence', ['deactivate'], io), 0);
    assert.equal(await runServerCommand('licence', ['bogus'], io), 2);
  } finally {
    process.env = env;
  }
});

test('the update check reads the latest release only when asked, and sends nothing about the installation', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  try {
    assert.equal(calls.length, 0, 'nothing is read in the background');
    const r = await call('GET', '/admin/v1/licence/updates?refresh=1', service);
    assert.equal(r.statusCode, 200, r.body);
    const u = r.json();
    assert.equal(u.latest, null);
    assert.equal(u.signature.verified, false);
    assert.equal(u.updates_authorised, false);
    assert.match(u.summary, /Could not check for updates: no release manifest was found/);
    assert.deepEqual(
      calls.map((c) => c.url),
      ['https://github.com/icofcucam/bauta/releases/latest/download/release.json'],
    );
    assert.equal(calls[0].init?.method, 'GET');
    assert.equal(calls[0].init?.body, undefined);
    assert.equal(calls[0].init?.headers, undefined);
    // Asked again at once: answered from the last check, no new request.
    await call('GET', '/admin/v1/licence/updates?refresh=1', service);
    assert.equal(calls.length, 1);
    assert.equal((await call('GET', '/admin/v1/licence/updates', 'not-a-key')).statusCode, 401);
  } finally {
    globalThis.fetch = realFetch;
  }
});
