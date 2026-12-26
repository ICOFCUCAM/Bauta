import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { generateSigningKey, signLicence, type LicencePayload } from '../../src/licensing/format.js';
import { trustKeyForTests } from '../../src/licensing/keys.js';
import { grantSentinelForTests } from '../../src/licensing/sentinel.js';
import { freshServer, newIp } from './helpers.js';

/**
 * Sentinel needs a licence on self-hosted installations (owner decision, December 2026): without
 * one, Sentinel's protections and workspace are off on the server side, while BautaBase's built-in
 * protections keep running. Cloud licences and licences in their grace period keep it on; an
 * installation upgraded from a version before this keeps it for 30 days.
 */
let s: Server;
let service: string;
let installation = '';
const key = generateSigningKey();
trustKeyForTests('test-sl', key.publicKey);
const DAY = 86_400_000;

const call = (method: string, url: string, payload?: object, ip = newIp(), headers: Record<string, string> = {}) =>
  s.app.inject({
    method: method as 'GET',
    url,
    payload,
    headers: { apikey: service, ...headers },
    remoteAddress: ip,
  });

function licence(over: Partial<LicencePayload> = {}, features = ['advanced_sentinel']) {
  const now = Date.now();
  return signLicence(
    {
      v: 1,
      kid: 'test-sl',
      id: `lic_${Math.random().toString(36).slice(2, 10)}`,
      licensee: 'Acme Ltd',
      plan: 'professional',
      edition: 'self-hosted',
      installations: [installation],
      entitlements: { production_installations: 1, projects: 5, studio_members: null, features },
      issued_at: new Date(now - DAY).toISOString(),
      starts_at: new Date(now - DAY).toISOString(),
      expires_at: new Date(now + 200 * DAY).toISOString(),
      grace_days: 14,
      ...over,
    },
    key.privateKeyPem,
  );
}

/** An attack the bundled rules block (SQL injection in the query string). */
const ATTACK = '/rest/v1/docs?snippet=' + encodeURIComponent('cat /etc/passwd; ls');

before(async () => {
  grantSentinelForTests(false);
  s = await freshServer('bauta_test_sentinel_licence');
  await s.app.ready();
  service = await s.ctx.jwt.serviceKey;
  installation = (await call('GET', '/admin/v1/licence')).json().installation_id;
});
after(async () => {
  grantSentinelForTests(true);
  await s?.close();
});

test('a new installation gets no upgrade bridge: Sentinel is off and says why', async () => {
  const r = (await call('GET', '/admin/v1/licence')).json();
  assert.equal(r.state, 'unlicensed');
  assert.equal(r.sentinel.active, false);
  assert.equal(r.sentinel.reason, 'unlicensed');
  assert.match(r.sentinel.message, /built-in protections/);
});

test('unlicensed: no signature rules, no behavioural blocks, no IP blocks', async () => {
  const ip = newIp();
  const r = await call('GET', ATTACK, undefined, ip, { apikey: '' });
  assert.equal(r.statusCode, 401, 'the rules do not run: the request reaches the API, which wants a key');
  // Scanning many missing paths would get an address blocked by Sentinel; not without a licence.
  for (let i = 0; i < 30; i++) await call('GET', `/nothing-here-${i}`, undefined, ip, { apikey: '' });
  assert.notEqual((await call('GET', '/rest/v1/', undefined, ip)).statusCode, 403);
  assert.equal(s.ctx.sentinel.blockedReason(ip), null);
});

test('unlicensed: the built-in protections keep running (per-address and sign-in rate limits)', async () => {
  const ip = newIp();
  let limited = false;
  for (let i = 0; i < 80 && !limited; i++) {
    const r = await call(
      'POST',
      '/auth/v1/token?grant_type=password',
      { email: 'x@example.com', password: 'nope' },
      ip,
    );
    if (r.statusCode === 429) limited = true;
  }
  assert.ok(limited, 'sign-in is still rate limited');
});

test('unlicensed: the Sentinel API refuses on the server side; the audit log stays available', async () => {
  for (const [m, u] of [
    ['GET', '/sentinel/v1/report'],
    ['GET', '/sentinel/v1/events'],
    ['GET', '/sentinel/v1/blocks'],
    ['POST', '/sentinel/v1/blocks'],
    ['GET', '/sentinel/v1/rules'],
    ['GET', '/sentinel/v1/incidents'],
  ]) {
    const r = await call(m, u, m === 'POST' ? { ip: '203.0.113.9' } : undefined);
    assert.equal(r.statusCode, 403, `${m} ${u}: ${r.body}`);
    assert.equal(r.json().code, 'sentinel_unlicensed');
  }
  assert.equal((await call('GET', '/sentinel/v1/audit-log')).statusCode, 200);
  // Without credentials the caller learns nothing about the licence.
  const anon = await call('GET', '/sentinel/v1/report', undefined, newIp(), { apikey: '' });
  assert.equal(anon.statusCode, 401);
});

test('unlicensed: administrators are told in the issues inbox and the release gates', async () => {
  const issues = (await call('GET', '/admin/v1/issues')).json();
  const n = issues.open.find((i: { id: string }) => i.id.startsWith('licence:sentinel_'));
  assert.ok(n, JSON.stringify(issues.open.map((i: { id: string }) => i.id)));
  assert.equal(n.title, 'Sentinel is off: no active licence');
  assert.equal(n.link, '#/licence');
});

test('activating a licence turns Sentinel on at once, and the change is recorded', async () => {
  const r = await call('PUT', '/admin/v1/licence', { licence: licence() });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().sentinel.active, true);
  assert.equal(r.json().sentinel.reason, 'licensed');
  assert.equal(r.json().sentinel.advanced, true);
  const blocked = await call('GET', ATTACK, undefined, newIp(), { apikey: '' });
  assert.equal(blocked.statusCode, 403, blocked.body);
  assert.equal((await call('GET', '/sentinel/v1/report')).statusCode, 200);
  const events = (await call('GET', '/admin/v1/licence/events')).json() as { action: string }[];
  assert.ok(events.some((e) => e.action === 'sentinel_enabled'));
  const issues = (await call('GET', '/admin/v1/issues')).json();
  assert.ok(!issues.open.some((i: { id: string }) => i.id.startsWith('licence:sentinel_')));
});

test('a licence without Advanced Sentinel: protection runs, custom rules and the feed are refused', async () => {
  await call('PUT', '/admin/v1/licence', { licence: licence({}, []) });
  const st = (await call('GET', '/admin/v1/licence')).json().sentinel;
  assert.equal(st.active, true);
  assert.equal(st.advanced, false);
  const add = await call('POST', '/sentinel/v1/rules', {
    id: 'custom-x',
    category: 'custom',
    severity: 5,
    target: 'path',
    pattern: 'forbidden-thing',
  });
  assert.equal(add.statusCode, 403, add.body);
  assert.equal(add.json().code, 'sentinel_advanced_unlicensed');
  assert.equal((await call('POST', '/sentinel/v1/rules/update')).json().code, 'sentinel_advanced_unlicensed');
  assert.equal((await call('GET', '/sentinel/v1/rules')).statusCode, 200);
});

test('expiry: Sentinel keeps running in the grace period, then stops', async () => {
  await call('PUT', '/admin/v1/licence', {
    licence: licence({
      starts_at: new Date(Date.now() - 300 * DAY).toISOString(),
      issued_at: new Date(Date.now() - 300 * DAY).toISOString(),
      expires_at: new Date(Date.now() - 2 * DAY).toISOString(),
    }),
  });
  const grace = (await call('GET', '/admin/v1/licence')).json();
  assert.equal(grace.state, 'grace');
  assert.equal(grace.sentinel.active, true);
  assert.match(grace.sentinel.message, /grace period/);
  const issues = (await call('GET', '/admin/v1/issues')).json();
  assert.ok(issues.open.some((i: { title: string }) => /Sentinel stops in 12 days/.test(i.title)));

  await call('PUT', '/admin/v1/licence', {
    licence: licence({
      starts_at: new Date(Date.now() - 300 * DAY).toISOString(),
      issued_at: new Date(Date.now() - 300 * DAY).toISOString(),
      expires_at: new Date(Date.now() - 20 * DAY).toISOString(),
    }),
  });
  const expired = (await call('GET', '/admin/v1/licence')).json();
  assert.equal(expired.state, 'expired');
  assert.equal(expired.sentinel.active, false);
  assert.equal(expired.sentinel.reason, 'expired');
  assert.equal((await call('GET', '/sentinel/v1/report')).statusCode, 403);
  const events = (await call('GET', '/admin/v1/licence/events')).json() as { action: string }[];
  assert.ok(events.some((e) => e.action === 'sentinel_disabled'));
});

test('a cloud licence: full Sentinel, whatever features it lists', async () => {
  await call('PUT', '/admin/v1/licence', { licence: licence({ edition: 'cloud', plan: 'enterprise' }, []) });
  const st = (await call('GET', '/admin/v1/licence')).json().sentinel;
  assert.deepEqual([st.active, st.advanced, st.reason], [true, true, 'cloud']);
});

test('deactivating removes Sentinel; the upgrade bridge keeps it for its 30 days', async () => {
  const off = (await call('DELETE', '/admin/v1/licence')).json();
  assert.equal(off.sentinel.active, false);
  // An installation upgraded from an earlier version: the migration set the bridge.
  await s.ctx.db.query(`UPDATE bauta.installation SET sentinel_transition_until = now() + interval '20 days'`);
  const bridge = await s.sentinelLicence.refresh();
  assert.equal(bridge.active, true);
  assert.equal(bridge.reason, 'transition');
  assert.match(bridge.message, /upgraded from an earlier version/);
  const issues = (await call('GET', '/admin/v1/issues')).json();
  assert.ok(issues.open.some((i: { title: string }) => /Sentinel stops in 20 days without a licence/.test(i.title)));
  // The bridge ends: Sentinel stops.
  await s.ctx.db.query(`UPDATE bauta.installation SET sentinel_transition_until = now() - interval '1 minute'`);
  assert.equal((await s.sentinelLicence.refresh()).active, false);
});

test('the bridge migration gives it only to installations older than the upgrade', async () => {
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync(new URL('../../migrations/0098_sentinel_licence.sql', import.meta.url), 'utf8');
  await s.ctx.db.query(`UPDATE bauta.installation SET sentinel_transition_until = NULL, created_at = now()`);
  await s.ctx.db.query(sql);
  assert.equal(
    (await s.ctx.db.query(`SELECT sentinel_transition_until FROM bauta.installation`)).rows[0]
      .sentinel_transition_until,
    null,
    'a new installation gets no bridge',
  );
  await s.ctx.db.query(`UPDATE bauta.installation SET created_at = now() - interval '200 days'`);
  await s.ctx.db.query(sql);
  const until = (await s.ctx.db.query(`SELECT sentinel_transition_until AS u FROM bauta.installation`)).rows[0]
    .u as Date;
  assert.ok(Math.abs(until.getTime() - Date.now() - 30 * DAY) < 60_000, 'an upgraded installation gets 30 days');
});
