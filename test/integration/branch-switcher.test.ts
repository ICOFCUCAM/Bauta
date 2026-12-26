import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/**
 * Studio's branch switcher: with x-bauta-branch, the SQL editor, the table editor (and the REST
 * API it uses), the Database pages and migrations work on the branch's database; the rest of
 * BautaBase, the audit log included, stays on main. Only administrators may name a branch.
 */
const DB = 'bauta_test_branch_switcher';
let s: Server;
let service: string;
let anon: string;
const skip = !process.env.PG_BIN_DIR && 'PG_BIN_DIR not set';

before(async () => {
  s = await freshServer(DB, { BRANCH_MAX: '3' });
  service = await s.ctx.jwt.serviceKey;
  anon = await s.ctx.jwt.anonKey;
  await s.ctx.db.query(`
    CREATE TABLE public.items (id int PRIMARY KEY, name text);
    INSERT INTO public.items VALUES (1, 'one');
    GRANT SELECT ON public.items TO anon;
  `);
});

after(async () => {
  for (const b of await s.branches.list()) await s.branches.remove(b.name).catch(() => {});
  await s.close();
});

const call = (
  method: 'GET' | 'POST' | 'DELETE' | 'PATCH',
  url: string,
  opts: { payload?: object; branch?: string; key?: string } = {},
) =>
  s.app.inject({
    method,
    url,
    headers: {
      apikey: opts.key ?? service,
      ...(opts.key && opts.key !== service ? { authorization: `Bearer ${opts.key}` } : {}),
      ...(opts.branch ? { 'x-bauta-branch': opts.branch } : {}),
    },
    remoteAddress: newIp(),
    ...(opts.payload ? { payload: opts.payload } : {}),
  });

const sql = (query: string, branch?: string) => call('POST', '/admin/v1/sql', { payload: { query }, branch });

test('the SQL editor, table editor and schema follow the branch; main is untouched', { skip }, async () => {
  const r = await call('POST', '/admin/v1/branches', { payload: { name: 'feat' } });
  assert.equal(r.statusCode, 201, r.body);

  const db = await sql('SELECT current_database() AS d', 'feat');
  assert.equal(db.statusCode, 200, db.body);
  assert.equal(db.headers['x-bauta-branch'], 'feat');
  assert.equal(db.json().results[0].rows[0][0], `${DB}_branch_feat`);
  assert.equal((await sql('SELECT current_database()')).json().results[0].rows[0][0], DB);
  assert.equal((await sql('SELECT current_database()', 'main')).json().results[0].rows[0][0], DB);

  // DDL on the branch: the branch's schema cache sees it at once, main's never does.
  const ddl = await sql(`CREATE TABLE public.only_on_branch (id int PRIMARY KEY, note text)`, 'feat');
  assert.equal(ddl.statusCode, 200, ddl.body);
  const onBranch = await call('GET', '/admin/v1/schema', { branch: 'feat' });
  assert.ok(
    onBranch.json().tables.some((t: { name: string }) => t.name === 'only_on_branch'),
    'the branch schema lists the new table',
  );
  const onMain = await call('GET', '/admin/v1/schema');
  assert.ok(!onMain.json().tables.some((t: { name: string }) => t.name === 'only_on_branch'));
  const exists = await sql(`SELECT to_regclass('public.only_on_branch') IS NULL AS missing`);
  assert.equal(exists.json().results[0].rows[0][0], true, 'main has no such table');

  // The table editor's row calls (REST, as the service role) work on the branch.
  const ins = await call('POST', '/rest/v1/only_on_branch', { payload: { id: 1, note: 'hi' }, branch: 'feat' });
  assert.equal(ins.statusCode, 201, ins.body);
  const rows = await call('GET', '/rest/v1/only_on_branch?select=*', { branch: 'feat' });
  assert.deepEqual(rows.json(), [{ id: 1, note: 'hi' }]);
  assert.equal((await call('GET', '/rest/v1/only_on_branch')).statusCode, 404, 'not on main');
  // A branch made without data: main's row isn't there.
  assert.deepEqual((await call('GET', '/rest/v1/items', { branch: 'feat' })).json(), []);
  assert.equal((await call('GET', '/rest/v1/items')).json().length, 1);

  // Database pages: the snapshot is the branch's.
  const snap = await call('GET', '/admin/v1/database/snapshot', { branch: 'feat' });
  assert.equal(snap.statusCode, 200, snap.body);
  assert.match(snap.body, /only_on_branch/);

  // The audit log stays on main, and says which branch the work was on.
  const audit = await s.ctx.db.query(
    `SELECT detail->>'branch' AS branch FROM bauta.audit_log WHERE action = 'sql.execute' AND detail->>'query' LIKE 'CREATE TABLE public.only_on_branch%'`,
  );
  assert.deepEqual(audit.rows, [{ branch: 'feat' }]);
  const onBranchAudit = await sql(`SELECT count(*)::int FROM bauta.audit_log`, 'feat');
  assert.equal(onBranchAudit.json().results[0].rows[0][0], 0, "the branch's audit log stays empty");

  // Routes that don't follow the switcher stay on main whatever the header says.
  const users = await call('GET', '/admin/v1/overview', { branch: 'feat' });
  assert.equal(users.statusCode, 200);
  assert.equal(users.headers['x-bauta-branch'], undefined);
});

test('only administrators may name a branch; unknown branches are refused', { skip }, async () => {
  const r = await call('GET', '/rest/v1/items', { key: anon, branch: 'feat' });
  assert.equal(r.statusCode, 403, r.body);
  assert.equal(r.json().error, 'branch_not_allowed');
  assert.equal((await call('GET', '/rest/v1/items', { key: anon })).statusCode, 200);

  const gone = await sql('SELECT 1', 'nope');
  assert.equal(gone.statusCode, 404);
  assert.equal(gone.json().error, 'branch_not_found');
  assert.equal((await sql('SELECT 1', 'Bad Name')).json().error, 'invalid_branch');

  // Acting as a user: the admin credential travels in apikey and must hold the route's permission.
  const tok = async (scopes: string[]) => {
    const t = await call('POST', '/admin/v1/tokens', { payload: { name: `t-${scopes.join('-')}`, scopes } });
    assert.equal(t.statusCode, 201, t.body);
    return t.json().token as string;
  };
  const asUser = (apikey: string) =>
    s.app.inject({
      method: 'GET',
      url: '/rest/v1/items',
      headers: { apikey, authorization: `Bearer ${anon}`, 'x-bauta-branch': 'feat' },
      remoteAddress: newIp(),
    });
  const logsOnly = await asUser(await tok(['logs:read']));
  assert.equal(logsOnly.statusCode, 403, logsOnly.body);
  assert.equal(logsOnly.json().error, 'branch_not_allowed');
  const reader = await asUser(await tok(['data:read']));
  assert.equal(reader.statusCode, 200, reader.body);
  assert.equal(reader.headers['x-bauta-branch'], 'feat');
});

test('reset and delete close the branch connections; the switcher reopens or refuses', { skip }, async () => {
  assert.equal((await sql('SELECT 1', 'feat')).statusCode, 200);
  const reset = await call('POST', '/admin/v1/branches/feat/reset', { payload: {} });
  assert.equal(reset.statusCode, 200, reset.body);
  const after = await sql(`SELECT to_regclass('public.only_on_branch') IS NULL AS missing`, 'feat');
  assert.equal(after.statusCode, 200, after.body);
  assert.equal(after.json().results[0].rows[0][0], true, 'a reset branch is a fresh copy of main');
  const schema = await call('GET', '/admin/v1/schema', { branch: 'feat' });
  assert.ok(!schema.json().tables.some((t: { name: string }) => t.name === 'only_on_branch'));

  assert.equal((await call('DELETE', '/admin/v1/branches/feat')).statusCode, 204);
  const gone = await sql('SELECT 1', 'feat');
  assert.equal(gone.statusCode, 404);
  assert.equal(gone.json().error, 'branch_not_found');
});
