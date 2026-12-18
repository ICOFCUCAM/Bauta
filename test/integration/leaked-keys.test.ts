import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { Server } from '../../src/server.js';
import { signatureOk } from '../../src/admin/secret-scanning.js';
import { freshServer, newIp } from './helpers.js';

/**
 * Leaked secret keys and shortcut preferences (batch 9 theme 8): a key sent from a browser page or
 * reported by a secret scanner is marked leaked, raised once, counted by an alert rule, named by
 * the advisors and rotated in one step; members keep their keyboard shortcuts on their account.
 */
let s: Server;
let service: string;
const SCAN_SECRET = 'scanner-signing-secret-0123456789abcdef';

before(async () => {
  s = await freshServer('bauta_test_leaked_keys', {});
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(
    `CREATE TABLE public.items (id serial PRIMARY KEY); GRANT SELECT ON public.items TO service_role;`,
  );
  await s.ctx.schema.load();
});

after(async () => {
  await s?.close();
});

const call = (
  method: string,
  url: string,
  key?: string,
  payload?: object | string,
  headers: Record<string, string> = {},
) =>
  s.app.inject({
    method: method as 'GET',
    url,
    payload,
    headers: { ...(key ? { apikey: key } : {}), ...headers },
    remoteAddress: newIp(),
  });
const json = (r: { body: string }) => JSON.parse(r.body);
const flush = () => (s.ctx.telemetry as unknown as { flush(): Promise<void> }).flush();
const keyRow = async (id: string) =>
  json(await call('GET', '/admin/v1/api-keys', service)).items.find((k: { id: string }) => k.id === id);
const leakEvents = async (id: string) => {
  await flush();
  const r = await s.ctx.db.query(
    `SELECT data FROM bauta.logs WHERE event = 'security.secret_key_leaked' AND data->>'api_key' = $1`,
    [id],
  );
  return r.rows.map((x) => x.data);
};
const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 50 && !(await check()); i++) await new Promise((r) => setTimeout(r, 20));
};

test('a secret key used from a browser is marked leaked once, alerted, and rotated', async () => {
  const created = json(await call('POST', '/admin/v1/api-keys', service, { kind: 'secret', name: 'worker' }));
  const secret = created.secret as string;
  assert.equal((await call('GET', '/rest/v1/items', secret)).statusCode, 200);

  for (let i = 0; i < 2; i++) {
    const r = await call('GET', '/rest/v1/items', secret, undefined, { origin: 'https://shop.example' });
    assert.equal(r.statusCode, 401);
  }
  await until(async () => !!(await keyRow(created.id)).leaked_at);
  const k = await keyRow(created.id);
  assert.ok(k.leaked_at, 'marked leaked');
  assert.equal(k.leak_source, 'browser');
  assert.equal(k.leak_url, 'https://shop.example');
  await until(async () => (await leakEvents(created.id)).length > 0);
  const events = await leakEvents(created.id);
  assert.equal(events.length, 1, 'raised once, however often it is seen');
  assert.equal(events[0].revoked, false);
  const audited = await s.ctx.db.query(
    `SELECT 1 FROM bauta.audit_log WHERE action = 'api_key.leaked' AND target = $1`,
    [created.id],
  );
  assert.equal(audited.rowCount, 1);

  // An alert rule counts leaked keys that still work.
  const kinds = JSON.stringify(json(await call('GET', '/admin/v1/alerts/kinds', service)));
  assert.ok(kinds.includes('leaked_secret_keys'));
  const rule = await call('POST', '/admin/v1/alerts/rules', service, {
    name: 'Leaked keys',
    kind: 'leaked_secret_keys',
    threshold: 0,
    window_min: 5,
    severity: 'critical',
  });
  assert.equal(rule.statusCode, 200, rule.body);
  const incident = async () =>
    (
      await s.ctx.db.query(`SELECT id, resolved_at, message FROM bauta.alert_incidents WHERE rule_id = $1`, [
        json(rule).id,
      ])
    ).rows[0];
  const ev = json(await call('POST', '/admin/v1/alerts/evaluate', service));
  assert.equal(ev.opened.length, 1, JSON.stringify(ev));
  assert.equal((await incident()).resolved_at, null);
  assert.match((await incident()).message, /Secret API keys marked leaked/);

  // The advisors name it, with how to fix it.
  const run = await call('POST', '/admin/v1/database/advisor/run', service);
  assert.equal(run.statusCode, 200, run.body);
  const finding = (
    await s.ctx.db.query(`SELECT * FROM bauta.advisor_findings WHERE kind = 'secret_key_exposed' AND object = $1`, [
      created.id,
    ])
  ).rows[0];
  assert.ok(finding, 'advisor finding');
  assert.match(finding.title, /“worker” has leaked/);
  assert.match(finding.detail, /shop\.example/);
  assert.match(finding.detail, /Rotate it/);

  // Rotate, keeping the old key until servers move: both work, the old one points at the new.
  const rot = await call('POST', `/admin/v1/api-keys/${created.id}/rotate`, service, { revoke_old: false });
  assert.equal(rot.statusCode, 201, rot.body);
  const { key: next, old } = json(rot);
  assert.match(next.secret, /^bauta_secret_/);
  assert.equal(next.name, 'worker');
  assert.equal(old.replaced_by, next.id);
  assert.equal(old.revoked_at, null);
  assert.equal((await call('GET', '/rest/v1/items', next.secret)).statusCode, 200);
  assert.equal((await call('GET', '/rest/v1/items', secret)).statusCode, 200, 'old key works until revoked');
  const twice = await call('POST', `/admin/v1/api-keys/${created.id}/rotate`, service, {});
  assert.equal(twice.statusCode, 409);
  assert.equal(json(twice).code, 'already_rotated');
  await call('POST', '/admin/v1/database/advisor/run', service);
  const replaced = (
    await s.ctx.db.query(
      `SELECT detail FROM bauta.advisor_findings WHERE kind = 'secret_key_exposed' AND object = $1`,
      [created.id],
    )
  ).rows[0];
  assert.match(replaced.detail, /A new key replaces it/);

  // Revoking the old key resolves the incident.
  assert.equal((await call('DELETE', `/admin/v1/api-keys/${created.id}`, service)).statusCode, 200);
  assert.equal((await call('GET', '/rest/v1/items', secret)).statusCode, 401);
  const ev2 = json(await call('POST', '/admin/v1/alerts/evaluate', service));
  assert.equal(ev2.resolved.length, 1, JSON.stringify(ev2));
  assert.ok((await incident()).resolved_at, 'resolved once the leaked key is revoked');

  // Rotating and revoking at once.
  const other = json(await call('POST', '/admin/v1/api-keys', service, { kind: 'secret', name: 'cron' }));
  const both = json(await call('POST', `/admin/v1/api-keys/${other.id}/rotate`, service, { revoke_old: true }));
  assert.ok(both.old.revoked_at);
  assert.equal((await call('GET', '/rest/v1/items', other.secret)).statusCode, 401);
  assert.equal((await call('GET', '/rest/v1/items', both.key.secret)).statusCode, 200);
  const audit = await s.ctx.db.query(`SELECT detail FROM bauta.audit_log WHERE action = 'api_key.rotate' ORDER BY id`);
  assert.equal(audit.rowCount, 2);
  assert.equal(audit.rows[1].detail.revoked_old, true);
});

test('secret scanner reports: signed, labelled like GitHub, marked or revoked', async () => {
  const sign = (body: string, secret = SCAN_SECRET) =>
    `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  assert.ok(signatureOk('k', 'b', sign('b', 'k')));
  assert.ok(!signatureOk('k', 'b', sign('c', 'k')));
  assert.ok(!signatureOk('k', 'b', 'sha1=abc'));

  const post = (body: string, sig?: string) =>
    call('POST', '/secret-scanning/v1/report', undefined, body, {
      'content-type': 'application/json',
      ...(sig ? { 'x-bauta-signature': sig } : {}),
    });
  assert.equal((await post('[]', sign('[]'))).statusCode, 404, 'off until a secret is set');
  const short = await call('PATCH', '/admin/v1/settings', service, { values: { SECRET_SCANNING_SECRET: 'short' } });
  assert.equal(short.statusCode, 422, short.body);
  const set = await call('PATCH', '/admin/v1/settings', service, { values: { SECRET_SCANNING_SECRET: SCAN_SECRET } });
  assert.equal(set.statusCode, 200, set.body);

  const leak = json(await call('POST', '/admin/v1/api-keys', service, { kind: 'secret', name: 'billing' }));
  const pub = json(await call('GET', '/admin/v1/api-keys', service)).items.find(
    (k: { kind: string }) => k.kind === 'publishable',
  );
  const body = JSON.stringify([
    {
      token: leak.secret,
      type: 'bauta_secret_key',
      url: 'https://github.com/acme/app/blob/main/.env',
      source: 'github',
    },
    { token: pub.value, type: 'bauta_publishable_key', url: 'https://github.com/acme/app/blob/main/web.js' },
    { token: 'bauta_secret_' + 'x'.repeat(43), url: 'https://example.com' },
  ]);
  assert.equal((await post(body)).statusCode, 401, 'unsigned');
  assert.equal((await post(body, sign(body, 'another-secret-another-secret-0000'))).statusCode, 401, 'wrong secret');
  assert.equal((await post(`${body} `, sign(body))).statusCode, 401, 'body changed');
  assert.equal(
    (await call('POST', '/secret-scanning/v1/report', service, body, { 'content-type': 'application/json' }))
      .statusCode,
    401,
  );

  const ok = await post(body, sign(body));
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(
    json(ok).map((x: { token_type: string; label: string }) => [x.token_type, x.label]),
    [
      ['bauta_secret_key', 'true_positive'],
      ['bauta_publishable_key', 'false_positive'],
    ],
  );
  const k = await keyRow(leak.id);
  assert.equal(k.leak_source, 'scanner:github');
  assert.equal(k.leak_url, 'https://github.com/acme/app/blob/main/.env');
  assert.equal(k.revoked_at, null, 'marked, not revoked, by default');
  assert.equal((await leakEvents(leak.id)).length, 1);

  // A false alarm is cleared by hand.
  const cleared = await call('POST', `/admin/v1/api-keys/${leak.id}/clear-leak`, service);
  assert.equal(cleared.statusCode, 200);
  assert.equal(json(cleared).leaked_at, null);

  // With API_KEYS_REVOKE_LEAKED the key stops working at once.
  await call('PATCH', '/admin/v1/settings', service, { values: { API_KEYS_REVOKE_LEAKED: true } });
  const again = await post(body, sign(body));
  assert.equal(again.statusCode, 200);
  const gone = await keyRow(leak.id);
  assert.ok(gone.revoked_at);
  assert.equal(gone.revoked_by, 'secret-scanner');
  assert.equal((await call('GET', '/rest/v1/items', leak.secret)).statusCode, 401);
  const evs = await leakEvents(leak.id);
  assert.equal(evs.at(-1).revoked, true);

  // The same report from Studio or a script with an admin credential.
  await call('PATCH', '/admin/v1/settings', service, { values: { API_KEYS_REVOKE_LEAKED: false } });
  const third = json(await call('POST', '/admin/v1/api-keys', service, { kind: 'secret', name: 'reports' }));
  const admin = await call('POST', '/admin/v1/api-keys/report-leaks', service, [
    { token: third.secret, url: 'https://pastebin.example/abc' },
  ]);
  assert.equal(admin.statusCode, 200, admin.body);
  assert.deepEqual(json(admin).leaked, [{ id: third.id, name: 'reports', revoked: false }]);
  assert.equal((await call('POST', '/admin/v1/api-keys/report-leaks', service, [])).statusCode, 400);
  assert.equal((await keyRow(third.id)).leak_source, 'scanner');
});

test('keyboard shortcut preferences are kept on the member account', async () => {
  // Only a member has an account to keep them on.
  const svc = await call('GET', '/admin/v1/me/preferences', service);
  assert.equal(svc.statusCode, 403);
  assert.equal(json(svc).code, 'member_required');

  const inv = json(await call('POST', '/admin/v1/members', service, { email: 'kai@example.com', role: 'developer' }));
  const token = new URL(inv.invite_url).hash.split('token=')[1];
  const password = 'Shortcut-Passphrase-42';
  assert.equal(
    (await call('POST', '/admin/v1/invites/accept', undefined, { token, name: 'Kai', password })).statusCode,
    200,
  );
  const session = json(await call('POST', '/admin/v1/session', undefined, { email: 'kai@example.com', password }))
    .access_token as string;

  assert.deepEqual(json(await call('GET', '/admin/v1/me/preferences', session)), { shortcuts: {} });
  const put = await call('PUT', '/admin/v1/me/preferences', session, {
    shortcuts: { palette: 'mod+shift+p', theme: false, run: 'shift+enter' },
  });
  assert.equal(put.statusCode, 200, put.body);
  assert.deepEqual(json(await call('GET', '/admin/v1/me/preferences', session)), {
    shortcuts: { palette: 'mod+shift+p', theme: false, run: 'shift+enter' },
  });
  for (const bad of [{ shortcuts: { 'Bad Id': false } }, { shortcuts: { run: 'mod+hyper+x' } }, { shortcuts: [] }]) {
    const r = await call('PUT', '/admin/v1/me/preferences', session, bad);
    assert.equal(r.statusCode, 400, JSON.stringify(bad));
    assert.equal(json(r).code, 'invalid_preferences');
  }
  // Reset: back to the defaults.
  await call('PUT', '/admin/v1/me/preferences', session, { shortcuts: {} });
  assert.deepEqual(json(await call('GET', '/admin/v1/me/preferences', session)), { shortcuts: {} });
});
