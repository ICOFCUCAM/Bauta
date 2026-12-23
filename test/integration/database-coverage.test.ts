import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';
import { noPrivateCluster, privateCluster, type PrivateCluster } from './private-pg.js';

/**
 * Database pages whose server side had no test: role creation and editing (the SQL Studio
 * generates, run on a real database), publications (bare table names resolved on the server),
 * resetting query statistics, and a member's authenticator surviving a password reset.
 */
const roleModule: string = '../../studio/app/pages/role-sql.js';
const { newRoleSql, editRoleSql } = (await import(roleModule)) as {
  newRoleSql: (r: Record<string, unknown>, names: string[]) => string;
  editRoleSql: (r: Record<string, unknown>, v: Record<string, unknown>) => string;
};

let s: Server;
let service: string;

/** Roles belong to the whole PostgreSQL server, not the test database: clear them out each run. */
const dropRoles = async () => {
  for (const r of ['b11cov "reader"', 'b11cov_editors', 'b11cov_worker', 'b11cov_batch'])
    await s.ctx.db.query(`DROP ROLE IF EXISTS "${r.replace(/"/g, '""')}"`);
};

before(async () => {
  s = await freshServer('bauta_test_database_coverage');
  service = await s.ctx.jwt.serviceKey;
  await dropRoles();
});

after(async () => {
  await dropRoles();
  await s?.close();
});

const call = (srv: Server, key: string | undefined, method: string, url: string, payload?: unknown) =>
  srv.app.inject({
    method: method as 'GET',
    url,
    remoteAddress: newIp(),
    headers: key ? { apikey: key } : {},
    ...(payload !== undefined && { payload: payload as object }),
  });
const admin = (method: string, url: string, payload?: unknown) => call(s, service, method, url, payload);
const sql = async (query: string) => {
  const r = (await admin('POST', '/admin/v1/sql', { query })).json();
  assert.equal(r.error, undefined, `${query}: ${JSON.stringify(r.error)}`);
  return r;
};
const role = async (name: string) =>
  ((await admin('GET', '/admin/v1/database/roles')).json() as Record<string, unknown>[]).find((r) => r.name === name);

test('new role (88): a login role with a password and its groups; unknown groups are left out', async () => {
  const names = ((await admin('GET', '/admin/v1/database/roles')).json() as { name: string }[]).map((r) => r.name);
  const text = newRoleSql(
    { name: 'b11cov "reader"', login: true, password: "it's-a-long-passphrase", member_of: 'authenticated, nope' },
    names,
  );
  assert.equal(
    text,
    `CREATE ROLE "b11cov ""reader""" LOGIN PASSWORD 'it''s-a-long-passphrase';\nGRANT "authenticated" TO "b11cov ""reader""";`,
  );
  await sql(text);
  const r = await role('b11cov "reader"');
  assert.ok(r);
  assert.equal(r.login, true);
  assert.deepEqual(r.member_of, ['authenticated']);
  // It can sign in with that password.
  const { rows } = await s.ctx.db.query(`SELECT rolpassword IS NOT NULL AS has FROM pg_authid WHERE rolname = $1`, [
    'b11cov "reader"',
  ]);
  assert.equal(rows[0].has, true);
  // A group (no login) gets no password even if one is typed.
  const group = newRoleSql(
    { name: 'b11cov_editors', login: false, password: 'ignored-password', member_of: '' },
    names,
  );
  assert.equal(group, 'CREATE ROLE "b11cov_editors" NOLOGIN;');
  await sql(group);
  assert.equal((await role('b11cov_editors'))?.login, false);
});

test('edit role (53): only changed attributes, rename, and nothing when nothing changed', async () => {
  await sql(`CREATE ROLE b11cov_worker LOGIN CONNECTION LIMIT 5`);
  const before = await role('b11cov_worker');
  assert.ok(before);
  assert.equal(before.connection_limit, 5);
  const same = { ...before, connection_limit: String(before.connection_limit), valid_until: '' };
  assert.equal(editRoleSql(before, same), '', 'the form unchanged');

  const changed = editRoleSql(before, {
    ...same,
    login: false,
    createdb: true,
    inherit: !before.inherit,
    connection_limit: '10',
    valid_until: '2030-01-01',
    name: 'b11cov_batch',
  });
  assert.equal(
    changed,
    `ALTER ROLE "b11cov_worker" NOLOGIN CREATEDB ${before.inherit ? 'NOINHERIT' : 'INHERIT'} CONNECTION LIMIT 10 VALID UNTIL '2030-01-01';\nALTER ROLE "b11cov_worker" RENAME TO "b11cov_batch";`,
  );
  await sql(changed);
  assert.equal(await role('b11cov_worker'), undefined);
  const after = await role('b11cov_batch');
  assert.ok(after);
  assert.equal(after.login, false);
  assert.equal(after.createdb, true);
  assert.equal(after.inherit, !before.inherit);
  assert.equal(after.connection_limit, 10);
  assert.match(String(after.valid_until), /^2030-01-01/);
  // Clearing the date and the limit puts them back; untouched flags are not repeated.
  const back = editRoleSql(after, {
    ...after,
    connection_limit: '',
    valid_until: '',
  });
  assert.equal(back, `ALTER ROLE "b11cov_batch" CONNECTION LIMIT -1 VALID UNTIL 'infinity';`);
  await sql(back);
  const cleared = await role('b11cov_batch');
  assert.equal(cleared?.connection_limit, -1);
  assert.match(String(cleared?.valid_until ?? 'infinity'), /infinity|null/);
});

test('publications (71): bare names are in public, unknown tables are refused, all tables only on request', async () => {
  await s.ctx.db.query(`
    CREATE TABLE public.orders (id int PRIMARY KEY);
    CREATE SCHEMA shop;
    CREATE TABLE shop.items (id int PRIMARY KEY);
  `);
  const plan = (payload: unknown) => admin('POST', '/admin/v1/database/publications/sql', payload);
  const ok = await plan({ name: 'to_warehouse', tables: 'orders, shop.items, orders', publish: 'insert, update' });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(
    ok.json().sql,
    `CREATE PUBLICATION "to_warehouse" FOR TABLE "public"."orders", "shop"."items" WITH (publish = 'insert, update');`,
  );
  await sql(ok.json().sql);
  const pubs = (await admin('GET', '/admin/v1/database/publications')).json() as {
    name: string;
    tables: string[];
    insert: boolean;
    delete: boolean;
  }[];
  const p = pubs.find((x) => x.name === 'to_warehouse')!;
  assert.deepEqual(p.tables, ['public.orders', 'shop.items']);
  assert.equal(p.insert, true);
  assert.equal(p.delete, false);

  // A bare name that is not in public (items lives in shop) is unknown, never dropped from the list.
  const unknown = await plan({ name: 'x', tables: ['items', 'orders'] });
  assert.equal(unknown.statusCode, 400);
  assert.equal(unknown.json().code, 'unknown_table');
  assert.match(unknown.json().message, /No such table: public\.items/);
  // No tables at all would be every table: only with all_tables.
  assert.equal((await plan({ name: 'x', tables: ' , ' })).json().code, 'no_tables');
  const all = await plan({ name: 'everything', all_tables: true });
  assert.equal(all.json().sql, 'CREATE PUBLICATION "everything" FOR ALL TABLES;');
  assert.equal((await plan({ name: 'x', all_tables: true, tables: ['orders'] })).statusCode, 400);
  // A typo in the changes to send is refused rather than ignored.
  assert.equal((await plan({ name: 'x', tables: ['orders'], publish: ['insret'] })).statusCode, 400);
  // Quotes typed around names are taken off; the name is quoted in the SQL.
  const quoted = await plan({ name: 'odd"name', tables: ['"orders"'] });
  assert.equal(quoted.json().sql, 'CREATE PUBLICATION "odd""name" FOR TABLE "public"."orders";');
  assert.equal(
    (await call(s, undefined, 'POST', '/admin/v1/database/publications/sql', { name: 'x' })).statusCode,
    401,
  );
});

test('query performance reset (298): refused without pg_stat_statements, and when it is not preloaded', async () => {
  await s.ctx.db.query(`DROP EXTENSION IF EXISTS pg_stat_statements`);
  const none = await admin('POST', '/admin/v1/database/query-performance/reset');
  assert.equal(none.statusCode, 409);
  assert.equal(none.json().code, 'not_installed');
  const perf = (await admin('GET', '/admin/v1/database/query-performance')).json();
  if (!perf.pg_stat_statements.preloaded) {
    await s.ctx.db.query(`CREATE EXTENSION pg_stat_statements`);
    const unloaded = await admin('POST', '/admin/v1/database/query-performance/reset');
    assert.equal(unloaded.statusCode, 422);
    assert.equal(unloaded.json().code, 'reset_failed');
    assert.match(unloaded.json().message, /shared_preload_libraries/);
    await s.ctx.db.query(`DROP EXTENSION pg_stat_statements`);
  }
});

let pc: PrivateCluster | undefined;
after(async () => {
  await pc?.stop();
});

test(
  'query performance reset (298): statistics start from zero, and the reset is audited',
  { skip: noPrivateCluster },
  async () => {
    pc = await privateCluster(5473, { shared_preload_libraries: 'pg_stat_statements' });
    const p = await pc.server('bauta_test_qperf_reset');
    const key = await p.ctx.jwt.serviceKey;
    await p.ctx.db.query(`CREATE EXTENSION pg_stat_statements`);
    for (let i = 0; i < 5; i++) await p.ctx.db.query(`SELECT $1::int AS marker_before_reset`, [i]);
    const marked = async () =>
      (
        (await call(p, key, 'GET', '/admin/v1/database/query-performance?sort=calls&limit=500')).json().statements as {
          query: string;
        }[]
      ).filter((x) => x.query.includes('marker_before_reset'));
    assert.equal((await marked()).length, 1);
    const perf = (await call(p, key, 'GET', '/admin/v1/database/query-performance')).json();
    assert.equal(perf.pg_stat_statements.preloaded, true);
    // Only the service key (or a member allowed to write SQL) may reset.
    assert.equal((await call(p, undefined, 'POST', '/admin/v1/database/query-performance/reset')).statusCode, 401);
    const r = await call(p, key, 'POST', '/admin/v1/database/query-performance/reset');
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json(), { reset: true });
    assert.deepEqual(await marked(), []);
    const { rows } = await p.ctx.db.query(
      `SELECT target FROM bauta.audit_log WHERE action = 'database.statistics_reset' ORDER BY id DESC LIMIT 1`,
    );
    assert.equal(rows[0]?.target, 'pg_stat_statements');
  },
);

test('forgot password with MFA (539): after a reset the new password still needs the authenticator code', async () => {
  const { base32Decode, totp, currentStep } = await import('../../src/auth/mfa.js');
  const PASSWORD = 'Coverage-Member-Passphrase-42';
  const anyone = (method: string, url: string, payload?: unknown, token?: string) =>
    s.app.inject({
      method: method as 'GET',
      url,
      remoteAddress: newIp(),
      headers: token ? { authorization: `Bearer ${token}` } : {},
      ...(payload !== undefined && { payload: payload as object }),
    });
  const inv = await admin('POST', '/admin/v1/members', { email: 'mfa.reset@example.com', role: 'developer' });
  assert.equal(inv.statusCode, 201, inv.body);
  const invite = new URL(inv.json().invite_url).hash.split('token=')[1];
  assert.equal(
    (await anyone('POST', '/admin/v1/invites/accept', { token: invite, name: 'M', password: PASSWORD })).statusCode,
    200,
  );
  const first = (
    await anyone('POST', '/admin/v1/session', { email: 'mfa.reset@example.com', password: PASSWORD })
  ).json();
  const setup = (await anyone('POST', '/admin/v1/me/mfa', undefined, first.access_token)).json();
  const secret = base32Decode(setup.secret);
  const verify = await anyone(
    'POST',
    '/admin/v1/me/mfa/verify',
    { code: totp(secret, currentStep()) },
    first.access_token,
  );
  assert.equal(verify.statusCode, 200, verify.body);

  // Forgot password: the emailed link sets a new one.
  await anyone('POST', '/admin/v1/session/reset', { email: 'mfa.reset@example.com' });
  const mail = (s.ctx.auth.mailer as unknown as { outbox: { to: string; text: string }[] }).outbox
    .filter((m) => m.to === 'mfa.reset@example.com')
    .at(-1)!;
  const token = /token=(stp_rst_[A-Za-z0-9_-]{43})/.exec(mail.text)![1];
  const NEW = 'Coverage-New-Passphrase-77';
  assert.equal((await anyone('POST', '/admin/v1/session/reset/complete', { token, password: NEW })).statusCode, 200);

  // The authenticator is still on the account: the new password alone is half a sign-in.
  const after = await anyone('POST', '/admin/v1/session', { email: 'mfa.reset@example.com', password: NEW });
  assert.equal(after.statusCode, 200, after.body);
  assert.equal(after.json().mfa, 'pending');
  const half = after.json().access_token as string;
  const page = '/admin/v1/database/roles';
  const refused = await anyone('GET', page, undefined, half);
  assert.equal(refused.statusCode, 403, refused.body);
  assert.equal((await anyone('POST', '/admin/v1/session/mfa', { code: '000000' }, half)).statusCode >= 400, true);
  // The code from the same authenticator (next time step: one step is used once) completes it.
  const done = await anyone('POST', '/admin/v1/session/mfa', { code: totp(secret, currentStep() + 1) }, half);
  assert.equal(done.statusCode, 200, done.body);
  assert.equal((await anyone('GET', page, undefined, half)).statusCode, 200);
});
