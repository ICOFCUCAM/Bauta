import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

/**
 * Settings → General (gap batch 9): the project name and installation id, restarting the
 * servers, and the settings file (export, compare, apply).
 */
let s: Server;
let service: string;
let restarts = 0;

before(async () => {
  s = await freshServer('bauta_test_project_general', { SERVER_RESTART_ENABLED: 'true', API_MAX_ROWS: '500' });
  service = await s.ctx.jwt.serviceKey;
  s.ctx.restart = () => restarts++;
});

after(async () => {
  await s.close();
});

const call = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) =>
  s.app.inject({ method, url, remoteAddress: '127.0.0.1', headers: { apikey: service }, payload });

test('the project name is a live setting shown with the installation id', async () => {
  const before = (await call('GET', '/admin/v1/project')).json();
  assert.equal(before.name, null);
  assert.match(before.installation_id, /\S{8,}/);
  assert.equal(before.restart_available, true);
  assert.equal((await call('PATCH', '/admin/v1/settings', { values: { PROJECT_NAME: 'Acme shop' } })).statusCode, 200);
  assert.equal((await call('GET', '/admin/v1/project')).json().name, 'Acme shop');
  assert.equal((await call('GET', '/admin/v1/overview')).json().project_name, 'Acme shop');
  await call('PATCH', '/admin/v1/settings', { values: { PROJECT_NAME: null } });
});

test('restart needs confirmation, is audited, and drains through the supervisor hook', async () => {
  assert.equal((await call('POST', '/admin/v1/restart', { scope: 'all' })).statusCode, 400);
  assert.equal((await call('POST', '/admin/v1/restart', { scope: 'everywhere', confirm: 'restart' })).statusCode, 400);
  const r = await call('POST', '/admin/v1/restart', { scope: 'this', confirm: 'restart' });
  assert.equal(r.statusCode, 202, r.body);
  assert.equal(r.json().restarting, 1);
  assert.equal(restarts, 0, 'the answer goes out before the restart');
  await new Promise((res) => setTimeout(res, 800));
  assert.equal(restarts, 1);
  const log = await s.ctx.db.query(`SELECT 1 FROM bauta.audit_log WHERE action = 'project.restart'`);
  assert.equal(log.rowCount, 1);
});

test('restart is refused without a supervisor', async () => {
  const hook = s.ctx.restart;
  s.ctx.cfg.restartEnabled = false;
  try {
    const r = await call('POST', '/admin/v1/restart', { confirm: 'restart' });
    assert.equal(r.statusCode, 409);
    assert.equal(r.json().code, 'restart_unavailable');
    assert.equal((await call('GET', '/admin/v1/project')).json().restart_available, false);
  } finally {
    s.ctx.cfg.restartEnabled = true;
    s.ctx.restart = hook;
  }
});

test('settings file: export without secret values, compare, then apply only the differences', async () => {
  const set = await call('PATCH', '/admin/v1/settings', {
    values: {
      AUTH_PASSWORD_MIN_LENGTH: 12,
      SMS_TWILIO_AUTH_TOKEN: 'hunter2-secret',
      CORS_ORIGINS: ['https://a.example'],
    },
  });
  assert.equal(set.statusCode, 200, set.body);
  const ex = await call('GET', '/admin/v1/settings/export');
  assert.equal(ex.statusCode, 200, ex.body);
  assert.match(String(ex.headers['content-disposition']), /bauta-settings\.json/);
  const file = ex.json();
  assert.equal(file.format, 'bauta-settings');
  assert.equal(file.values.AUTH_PASSWORD_MIN_LENGTH, 12);
  assert.equal(file.values.API_MAX_ROWS, 500, 'values from the environment are included');
  assert.deepEqual(file.values.CORS_ORIGINS, ['https://a.example']);
  assert.ok(!('SMS_TWILIO_AUTH_TOKEN' in file.values));
  assert.ok(file.secrets_set.includes('SMS_TWILIO_AUTH_TOKEN'));
  assert.ok(!ex.body.includes('hunter2-secret'));
  assert.ok(!('AUTH_SIGNUP_ENABLED' in file.values), 'defaults only with ?defaults=true');
  const all = (await call('GET', '/admin/v1/settings/export?defaults=true')).json();
  assert.ok('AUTH_SIGNUP_ENABLED' in all.values);

  // The same file changes nothing.
  const same = (await call('POST', '/admin/v1/settings/diff', file)).json();
  assert.deepEqual(same.changes, []);
  assert.equal(same.unchanged, Object.keys(file.values).length);

  // An edited file: one change, a list written as text, an unknown key and a bad value.
  const edited = {
    ...file,
    values: { ...file.values, AUTH_PASSWORD_MIN_LENGTH: 16, CORS_ORIGINS: 'https://a.example' },
  };
  const d = (await call('POST', '/admin/v1/settings/diff', edited)).json();
  assert.deepEqual(
    d.changes.map((c: { key: string; current: unknown; proposed: unknown }) => [c.key, c.current, c.proposed]),
    [['AUTH_PASSWORD_MIN_LENGTH', 12, 16]],
  );
  assert.deepEqual(d.problems, []);
  const bad = (
    await call('POST', '/admin/v1/settings/diff', { values: { NOT_A_SETTING: 1, AUTH_PASSWORD_MIN_LENGTH: 'many' } })
  ).json();
  assert.deepEqual(
    bad.problems.map((p: { key: string }) => p.key),
    ['NOT_A_SETTING', 'AUTH_PASSWORD_MIN_LENGTH'],
  );
  assert.equal((await call('POST', '/admin/v1/settings/diff', { format: 'other', values: {} })).statusCode, 400);

  // Apply = PATCH the changed keys; then the file matches.
  await call('PATCH', '/admin/v1/settings', { values: { AUTH_PASSWORD_MIN_LENGTH: 16 } });
  assert.deepEqual((await call('POST', '/admin/v1/settings/diff', edited)).json().changes, []);
  assert.ok((await s.ctx.db.query(`SELECT 1 FROM bauta.audit_log WHERE action = 'settings.export'`)).rowCount! >= 1);
});
