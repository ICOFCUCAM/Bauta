import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { Server } from '../../src/server.js';
import { findDeno } from '../../src/functions/runtime.js';
import { freshServer, newIp } from './helpers.js';

/**
 * Branches carry Edge Functions, function secrets and settings (batch 9 theme 8): copied when the
 * branch is made, changed on the branch only, compared, synced and merged into main.
 */
const deno = findDeno();
const hasDeno = !!deno && spawnSync(deno, ['--version']).status === 0;
const skip = (!process.env.PG_BIN_DIR && 'PG_BIN_DIR not set') || (!hasDeno && 'Deno is not installed');
let s: Server;
let service: string;

before(async () => {
  if (skip) return;
  s = await freshServer('bauta_test_branch_assets', { FUNCTIONS_DIR: '/tmp/bauta-test-branch-assets' });
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  if (!s) return;
  for (const b of await s.branches.list()) await s.branches.remove(b.name).catch(() => {});
  await s.close();
});

const req = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  s.app.inject({ method, url, headers: { apikey: service }, remoteAddress: newIp(), ...(payload ? { payload } : {}) });
const ok = async (method: Parameters<typeof req>[0], url: string, payload?: object) => {
  const r = await req(method, url, payload);
  assert.ok(r.statusCode < 300, `${method} ${url}: ${r.statusCode} ${r.body}`);
  return r.statusCode === 204 ? null : r.json();
};
const source = (word: string) => `Deno.serve(() => Response.json({ word: '${word}' }));\n`;
const summary = (d: { assets: { branch_changes: { kind: string; name: string; action: string }[] } }) =>
  d.assets.branch_changes.map((x) => `${x.action} ${x.kind} ${x.name}`).sort();

test('functions, secrets and settings are branched, compared, synced and merged', { skip }, async () => {
  await ok('PUT', '/admin/v1/functions/hello', { source: source('main'), verify_jwt: false });
  await ok('PUT', '/admin/v1/function-secrets/API_TOKEN', { value: 'main-token', description: 'the API' });
  await ok('PATCH', '/admin/v1/settings', { values: { SITE_URL: 'https://main.example.com' } });

  // A new branch has main's copies, and nothing differs yet.
  await ok('POST', '/admin/v1/branches', { name: 'fx' });
  const B = '/admin/v1/branches/fx';
  assert.deepEqual(
    (await ok('GET', `${B}/functions`)).map((f: { name: string }) => f.name),
    ['hello'],
  );
  assert.equal((await ok('GET', `${B}/functions/hello`)).source, source('main'));
  const secrets = await ok('GET', `${B}/secrets`);
  assert.deepEqual(
    secrets.map((x: { name: string }) => x.name),
    ['API_TOKEN'],
  );
  assert.equal(secrets[0].value_enc, undefined, 'secret values are never listed');
  let settings = await ok('GET', `${B}/settings`);
  assert.deepEqual(
    settings.map((x: { key: string; value: unknown; differs: boolean }) => [x.key, x.value, x.differs]),
    [['SITE_URL', 'https://main.example.com', false]],
  );
  let d = await ok('GET', `${B}/diff`);
  assert.deepEqual(d.assets, { branch_changes: [], main_changes: [], conflicts: [] });

  // Change them on the branch: main is untouched.
  const deployed = await ok('PUT', `${B}/functions/hello`, { source: source('branch') });
  assert.equal(deployed.created, false);
  await ok('PUT', `${B}/functions/bye`, { source: source('bye'), verify_jwt: false });
  await ok('PUT', `${B}/secrets/API_TOKEN`, { value: 'branch-token' });
  await ok('PUT', `${B}/secrets/NEW_ONE`, { value: 'n1', description: 'new' });
  await ok('PATCH', `${B}/settings`, { values: { SITE_URL: 'https://branch.example.com' } });
  let r = await req('PATCH', `${B}/settings`, { values: { SITE_URL: 'not a url' } });
  assert.equal(r.statusCode, 422, r.body);
  assert.equal(r.json().code, 'invalid_settings');
  r = await req('PATCH', `${B}/settings`, { values: { NOT_A_SETTING: 'x' } });
  assert.equal(r.json().code, 'unknown_setting');
  r = await req('PUT', `${B}/functions/broken`, { source: 'Deno.serve(() => {' });
  assert.ok(r.statusCode >= 400, 'a function that does not build is refused on the branch too');
  r = await req('PUT', `${B}/secrets/BAUTA_X`, { value: 'x' });
  assert.equal(r.statusCode, 400);

  assert.equal((await ok('GET', '/admin/v1/functions/hello')).source, source('main'));
  assert.equal((await req('GET', '/admin/v1/functions/bye')).statusCode, 404);
  assert.equal(s.ctx.cfg.auth.siteUrl, 'https://main.example.com');

  d = await ok('GET', `${B}/diff`);
  assert.deepEqual(summary(d), [
    'create function bye',
    'create secret NEW_ONE',
    'update function hello',
    'update secret API_TOKEN',
    'update setting SITE_URL',
  ]);
  const hello = d.assets.branch_changes.find((x: { name: string }) => x.name === 'hello');
  assert.deepEqual(hello.fields, ['source']);
  const site = d.assets.branch_changes.find((x: { name: string }) => x.name === 'SITE_URL');
  assert.equal(site.branch_value, 'https://branch.example.com');
  assert.equal(site.main_value, 'https://main.example.com');
  assert.equal(d.migration, null);
  assert.equal(d.risk, 'safe');
  const fd = await ok('GET', `${B}/functions/hello/diff`);
  assert.equal(fd.main.source, source('main'));
  assert.equal(fd.branch.source, source('branch'));

  // Changed differently on both sides: a conflict, and merging is refused.
  await ok('PUT', '/admin/v1/function-secrets/API_TOKEN', { value: 'rotated-on-main' });
  d = await ok('GET', `${B}/diff`);
  assert.deepEqual(
    d.conflicts.map((x: { object: string }) => x.object),
    ['secret API_TOKEN'],
  );
  r = await req('POST', `${B}/merge`, {});
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().code, 'conflicts');
  r = await req('POST', `${B}/sync`, {});
  assert.equal(r.json().code, 'conflicts');
  // The same value on the branch: already on main, so neither a conflict nor merged again.
  await ok('PUT', `${B}/secrets/API_TOKEN`, { value: 'rotated-on-main', description: 'the API' });
  d = await ok('GET', `${B}/diff`);
  assert.equal(d.conflicts.length, 0);
  assert.ok(!summary(d).includes('update secret API_TOKEN'));

  // Sync brings main's other changes in and keeps the branch's.
  await ok('PUT', '/admin/v1/function-secrets/MAIN_ONLY', { value: 'm' });
  d = await ok('GET', `${B}/diff`);
  assert.ok(d.assets.main_changes.some((x: { name: string }) => x.name === 'MAIN_ONLY'));
  const synced = await ok('POST', `${B}/sync`, {});
  assert.ok(synced.applied.some((x: { object: string }) => x.object === 'secret MAIN_ONLY'));
  assert.ok((await ok('GET', `${B}/secrets`)).some((x: { name: string }) => x.name === 'MAIN_ONLY'));
  d = await ok('GET', `${B}/diff`);
  assert.equal(d.assets.main_changes.length, 0);
  assert.deepEqual(summary(d), [
    'create function bye',
    'create secret NEW_ONE',
    'update function hello',
    'update setting SITE_URL',
  ]);

  // Merge: no schema changes, so no migration name; everything reaches main through its own API.
  const merged = await ok('POST', `${B}/merge`, {});
  assert.equal(merged.migration, null);
  assert.equal(merged.asset_changes.length, 4);
  assert.equal((await ok('GET', '/admin/v1/functions/hello')).source, source('branch'));
  assert.equal((await ok('GET', '/admin/v1/functions/hello/versions')).length >= 2, true);
  const res = await s.app.inject({ method: 'GET', url: '/functions/v1/bye', remoteAddress: newIp() });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().word, 'bye');
  const mainSecrets = await ok('GET', '/admin/v1/function-secrets');
  assert.ok(
    mainSecrets.some((x: { name: string; description: string }) => x.name === 'NEW_ONE' && x.description === 'new'),
  );
  assert.equal(s.ctx.cfg.auth.siteUrl, 'https://branch.example.com');
  d = await ok('GET', `${B}/diff`);
  assert.deepEqual(d.assets, { branch_changes: [], main_changes: [], conflicts: [] });
  r = await req('POST', `${B}/merge`, {});
  assert.equal(r.json().code, 'nothing_to_merge');
  const audit = await s.ctx.db.query(
    `SELECT detail FROM bauta.audit_log WHERE action = 'branch.merge' AND target = 'fx' ORDER BY id DESC LIMIT 1`,
  );
  assert.ok(audit.rows[0].detail.assets.includes('create function bye'));

  // Deleting a function on the branch is dangerous to merge.
  await ok('DELETE', `${B}/functions/bye`);
  d = await ok('GET', `${B}/diff`);
  assert.equal(d.risk, 'danger');
  r = await req('POST', `${B}/merge`, {});
  assert.equal(r.json().code, 'migration_dangerous');
  await ok('POST', `${B}/merge`, { allow_danger: true });
  assert.equal((await req('GET', '/admin/v1/functions/bye')).statusCode, 404);

  // A setting removed on the branch returns main to the environment when merged.
  await ok('PATCH', `${B}/settings`, { values: { SITE_URL: null } });
  settings = await ok('GET', `${B}/settings`);
  assert.deepEqual(
    settings.map((x: { key: string; on_branch?: boolean }) => [x.key, x.on_branch]),
    [['SITE_URL', false]],
  );
  d = await ok('GET', `${B}/diff`);
  assert.deepEqual(summary(d), ['delete setting SITE_URL']);

  // Reset: the branch's changes are thrown away and main's copies come back.
  await ok('PUT', `${B}/functions/hello`, { source: source('again') });
  await ok('POST', `${B}/reset`, {});
  assert.equal((await ok('GET', `${B}/functions/hello`)).source, source('branch'));
  d = await ok('GET', `${B}/diff`);
  assert.deepEqual(d.assets, { branch_changes: [], main_changes: [], conflicts: [] });
});

test('a merge with schema and function changes applies the migration, then the function', { skip }, async () => {
  await ok('POST', '/admin/v1/branches', { name: 'bad-settings' });
  const B = '/admin/v1/branches/bad-settings';
  const db = (await ok('GET', B.replace('/bad-settings', ''))).find((b: { name: string }) => b.name === 'bad-settings')
    .database as string;
  const pgc = new (await import('pg')).default.Client({
    connectionString: Object.assign(new URL(s.ctx.cfg.databaseUrl), { pathname: `/${db}` }).toString(),
  });
  await pgc.connect();
  await pgc.query(`CREATE TABLE public.tags (id int PRIMARY KEY)`);
  await pgc.end();
  await ok('PUT', `${B}/functions/tagger`, { source: source('tags') });
  const plan = await ok('GET', `${B}/diff`);
  assert.ok(plan.migration);
  let r = await req('POST', `${B}/merge`, {});
  assert.equal(r.statusCode, 400, 'a schema change needs a migration name');
  r = await req('POST', `${B}/merge`, { migration_name: '0100_tags.sql' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().migration, '0100_tags.sql');
  assert.deepEqual(r.json().asset_changes, [{ kind: 'function', name: 'tagger', action: 'create' }]);
  assert.equal((await s.ctx.db.query(`SELECT to_regclass('public.tags') AS t`)).rows[0].t, 'tags');
  assert.equal((await ok('GET', '/admin/v1/functions/tagger')).name, 'tagger');
});
