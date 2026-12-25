import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createControlServer, type ControlServer } from '../../src/control/server.js';
import { controlConfig, superadminCommand } from '../../src/control/main.js';
import { migrateControl } from '../../src/control/schema.js';
import { newIp } from './helpers.js';

/** The control plane, step C1 (docs/roadmap/CONTROL-PLANE.md): accounts, organisations, regions, projects. */
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
const DB = 'bauta_test_control';
let s: ControlServer;

before(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
  await admin.end();
  const url = new URL(ADMIN_URL);
  url.pathname = `/${DB}`;
  s = await createControlServer({
    databaseUrl: url.toString(),
    publicUrl: 'https://control.example.test',
    mail: { transport: 'memory', from: 'Bautabase <no-reply@example.test>' },
  });
});
after(async () => {
  await s?.close();
});

type Res = { status: number; body: any; headers: Record<string, unknown> };
async function call(
  method: string,
  url: string,
  token?: string,
  payload?: object,
  headers: Record<string, string> = {},
): Promise<Res> {
  const r = await s.app.inject({
    method: method as 'GET',
    url,
    payload,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    remoteAddress: newIp(),
  });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, headers: r.headers };
}

/** Sign up, confirm from the emailed link, sign in. */
async function person(email: string, password = 'correct horse 42') {
  const up = await call('POST', '/v1/signup', undefined, { email, password, name: email.split('@')[0] });
  assert.equal(up.status, 202, JSON.stringify(up.body));
  const mail = s.mailer.outbox.filter((m) => m.to === email).at(-1)!;
  const token = /#token=([\w-]+)/.exec(mail.text)![1];
  assert.equal((await call('POST', '/v1/verify', undefined, { token })).status, 200);
  const signin = await call('POST', '/v1/sessions', undefined, { email, password });
  assert.equal(signin.status, 201, JSON.stringify(signin.body));
  const me = await call('GET', '/v1/me', signin.body.token);
  return { token: signin.body.token as string, id: me.body.id as string };
}

async function hostReports(region: string, freeMb: number) {
  await s.pool.query(
    `INSERT INTO control.hosts (id, region_id, free_memory_mb, free_disk_mb, reported_at) VALUES ($1, $2, $3, 100000, now())
     ON CONFLICT (id) DO UPDATE SET free_memory_mb = $3, reported_at = now()`,
    [`host-${region}-1`, region, freeMb],
  );
}

test('sign-up: weak passwords refused, the same answer for existing addresses, one-use verification links', async () => {
  assert.equal(
    (await call('POST', '/v1/signup', undefined, { email: 'x@example.test', password: 'short' })).status,
    400,
  );
  assert.equal(
    (await call('POST', '/v1/signup', undefined, { email: 'bad', password: 'correct horse 42' })).status,
    400,
  );
  const first = await call('POST', '/v1/signup', undefined, {
    email: 'ada@example.test',
    password: 'correct horse 42',
  });
  const again = await call('POST', '/v1/signup', undefined, { email: 'Ada@Example.test', password: 'another pass 99' });
  assert.equal(first.status, 202);
  assert.deepEqual(again, { ...again, status: 202, body: first.body }, 'no hint that the address exists');
  assert.equal(s.mailer.outbox.filter((m) => m.to === 'ada@example.test').length, 1, 'no second email');
  const token = /#token=([\w-]+)/.exec(s.mailer.outbox.find((m) => m.to === 'ada@example.test')!.text)![1];
  const { rows } = await s.pool.query(`SELECT token_hash FROM control.account_tokens`);
  assert.ok(
    rows.every((r) => r.token_hash !== token),
    'only a hash is stored',
  );

  // Signed in but unconfirmed: can look, cannot create.
  const signin = await call('POST', '/v1/sessions', undefined, {
    email: 'ada@example.test',
    password: 'correct horse 42',
  });
  assert.equal(signin.status, 201);
  const org = await call('POST', '/v1/organizations', signin.body.token, { name: 'Ada Ltd' });
  assert.equal(org.status, 403);
  assert.equal(org.body.error, 'email_not_verified');

  assert.equal((await call('POST', '/v1/verify', undefined, { token })).status, 200);
  assert.equal((await call('POST', '/v1/verify', undefined, { token })).status, 400, 'a link works once');
  assert.equal((await call('POST', '/v1/organizations', signin.body.token, { name: 'Ada Ltd' })).status, 201);
});

test('sign-in: wrong passwords and unknown addresses get the same answer; sessions are stored hashed and end', async () => {
  const p = await person('grace@example.test');
  const wrong = await call('POST', '/v1/sessions', undefined, {
    email: 'grace@example.test',
    password: 'nope nope 12',
  });
  const unknown = await call('POST', '/v1/sessions', undefined, {
    email: 'nobody@example.test',
    password: 'nope nope 12',
  });
  assert.equal(wrong.status, 401);
  assert.deepEqual(wrong.body, unknown.body);
  const { rows } = await s.pool.query(`SELECT token_hash FROM control.sessions`);
  assert.ok(rows.every((r) => r.token_hash !== p.token));
  assert.equal((await call('DELETE', '/v1/sessions', p.token)).status, 204);
  assert.equal((await call('GET', '/v1/me', p.token)).status, 401);
  assert.equal((await call('GET', '/v1/organizations')).status, 401);
});

test('organisations and members: roles, the last owner, and other people’s organisations read as missing', async () => {
  const owner = await person('owner1@example.test');
  const dev = await person('dev1@example.test');
  const outsider = await person('out1@example.test');
  const org = await call('POST', '/v1/organizations', owner.token, { name: 'Acme' });
  assert.equal(org.status, 201);
  assert.equal(org.body.role, 'owner');
  const id = org.body.id as string;

  assert.equal((await call('GET', `/v1/organizations/${id}`, outsider.token)).status, 404);
  assert.equal((await call('GET', `/v1/organizations/org_doesnotexist`, outsider.token)).status, 404);

  const add = await call('POST', `/v1/organizations/${id}/members`, owner.token, {
    email: 'dev1@example.test',
    role: 'developer',
  });
  assert.equal(add.status, 201);
  assert.equal(
    (await call('POST', `/v1/organizations/${id}/members`, owner.token, { email: 'nobody@example.test' })).status,
    404,
  );
  assert.equal(
    (await call('POST', `/v1/organizations/${id}/members`, dev.token, { email: 'out1@example.test' })).status,
    403,
  );
  assert.equal((await call('PATCH', `/v1/organizations/${id}`, dev.token, { name: 'Hacked' })).status, 403);
  const members = await call('GET', `/v1/organizations/${id}/members`, dev.token);
  assert.deepEqual(members.body.members.map((m: { role: string }) => m.role).sort(), ['developer', 'owner']);

  // etag / If-Match
  const read = await call('GET', `/v1/organizations/${id}`, owner.token);
  const etag = String(read.headers.etag);
  assert.equal(
    (await call('PATCH', `/v1/organizations/${id}`, owner.token, { name: 'Acme AS' }, { 'if-match': etag })).status,
    200,
  );
  assert.equal(
    (await call('PATCH', `/v1/organizations/${id}`, owner.token, { name: 'Acme 2' }, { 'if-match': etag })).status,
    412,
  );

  // Roles: only owners make owners; the last owner stays.
  assert.equal(
    (await call('PATCH', `/v1/organizations/${id}/members/${owner.id}`, owner.token, { role: 'admin' })).status,
    409,
  );
  assert.equal(
    (await call('PATCH', `/v1/organizations/${id}/members/${dev.id}`, owner.token, { role: 'admin' })).status,
    200,
  );
  assert.equal(
    (await call('PATCH', `/v1/organizations/${id}/members/${dev.id}`, dev.token, { role: 'owner' })).status,
    403,
  );
  assert.equal((await call('DELETE', `/v1/organizations/${id}/members/${owner.id}`, owner.token)).status, 409);
  assert.equal(
    (await call('DELETE', `/v1/organizations/${id}/members/${dev.id}`, dev.token)).status,
    204,
    'anyone can leave',
  );
  assert.equal((await call('GET', `/v1/organizations/${id}`, dev.token)).status, 404);
});

test('regions: only open regions with a fresh host report and room for the size can take a project', async () => {
  const p = await person('regions@example.test');
  let r = (await call('GET', '/v1/regions', p.token)).body.regions as {
    id: string;
    status: string;
    selectable: boolean;
    available_sizes: string[];
  }[];
  assert.deepEqual(
    r.map((x) => x.id),
    ['de', 'fi', 'nl', 'no', 'se'],
  );
  assert.deepEqual(
    r.map((x) => x.status),
    ['open', 'planned', 'planned', 'planned', 'planned'],
  );
  assert.ok(
    r.every((x) => !x.selectable),
    'no host has reported yet: nothing to choose',
  );

  await hostReports('de', 1024 + 2048 + 100); // headroom 1024 + small (1024+1024) fits; medium does not
  r = (await call('GET', '/v1/regions', p.token)).body.regions;
  assert.deepEqual(r.find((x) => x.id === 'de')!.available_sizes, ['small']);
  assert.ok(r.find((x) => x.id === 'de')!.selectable);
  await s.pool.query(`UPDATE control.hosts SET reported_at = now() - interval '1 hour'`);
  r = (await call('GET', '/v1/regions', p.token)).body.regions;
  assert.ok(!r.find((x) => x.id === 'de')!.selectable, 'a stale report does not count');
});

test('projects: desired state with an operation, plan limits, capacity, roles and deletion', async () => {
  const owner = await person('proj@example.test');
  const dev = await person('projdev@example.test');
  const outsider = await person('projout@example.test');
  const org = (await call('POST', '/v1/organizations', owner.token, { name: 'Builders' })).body.id as string;
  await call('POST', `/v1/organizations/${org}/members`, owner.token, {
    email: 'projdev@example.test',
    role: 'developer',
  });
  await hostReports('de', 64000);

  const planned = await call('POST', '/v1/projects', owner.token, { organization: org, name: 'Web', region: 'fi' });
  assert.equal(planned.status, 409);
  assert.equal(planned.body.error, 'region_unavailable');
  const big = await call('POST', '/v1/projects', owner.token, {
    organization: org,
    name: 'Web',
    region: 'de',
    size: 'large',
  });
  assert.equal(big.status, 403, 'the Free plan stops at small');
  assert.equal(
    (await call('POST', '/v1/projects', dev.token, { organization: org, name: 'Web', region: 'de' })).status,
    403,
  );
  assert.equal(
    (await call('POST', '/v1/projects', outsider.token, { organization: org, name: 'Web', region: 'de' })).status,
    404,
  );

  const made = await call('POST', '/v1/projects', owner.token, { organization: org, name: 'Web', region: 'de' });
  assert.equal(made.status, 202, JSON.stringify(made.body));
  assert.equal(made.body.project.status, 'queued');
  assert.equal(made.body.project.region, 'de');
  assert.equal(made.body.operation.kind, 'create');
  assert.equal(made.body.operation.status, 'pending', 'nothing pretends to build it: the region agent (C2) does');
  assert.ok(!('host_id' in made.body.project), 'customers never see which host');

  assert.equal((await call('GET', `/v1/projects/${made.body.project.id}`, dev.token)).status, 200);
  assert.equal((await call('GET', `/v1/projects/${made.body.project.id}`, outsider.token)).status, 404);
  assert.equal((await call('GET', `/v1/operations/${made.body.operation.id}`, outsider.token)).status, 404);
  assert.equal((await call('GET', '/v1/projects', outsider.token)).body.projects.length, 0);

  // Free allows two; two requests at once cannot pass the limit together.
  const both = await Promise.all([
    call('POST', '/v1/projects', owner.token, { organization: org, name: 'Two', region: 'de' }),
    call('POST', '/v1/projects', owner.token, { organization: org, name: 'Three', region: 'de' }),
  ]);
  assert.deepEqual(both.map((x) => x.status).sort(), [202, 403]);

  // The organisation cannot be deleted while it has projects; a queued project goes at once.
  assert.equal((await call('DELETE', `/v1/organizations/${org}`, owner.token)).status, 409);
  assert.equal((await call('DELETE', `/v1/projects/${made.body.project.id}`, dev.token)).status, 403);
  const del = await call('DELETE', `/v1/projects/${made.body.project.id}`, owner.token);
  assert.equal(del.status, 202);
  assert.equal(del.body.operation.status, 'succeeded');
  const { rows } = await s.pool.query(`SELECT status FROM control.operations WHERE id = $1`, [made.body.operation.id]);
  assert.equal(rows[0].status, 'cancelled');
  // An active project is deleted by the agent: it waits as 'deleting'.
  const other = (await call('GET', `/v1/projects?organization=${org}`, owner.token)).body.projects[0];
  await s.pool.query(`UPDATE control.projects SET status = 'active' WHERE id = $1`, [other.id]);
  const del2 = await call('DELETE', `/v1/projects/${other.id}`, owner.token);
  assert.equal(del2.body.operation.status, 'pending');
  assert.equal((await call('GET', `/v1/projects/${other.id}`, owner.token)).body.status, 'deleting');
});

test('superadmin: granted only on the server; routes hidden from customers; plans, products and regions audited', async () => {
  const boss = await person('boss@example.test');
  const customer = await person('cust@example.test');
  assert.equal((await call('GET', '/v1/admin/organizations', boss.token)).status, 404, 'not advertised');

  const lines: string[] = [];
  const out = { log: (m: string) => lines.push(m), error: (m: string) => lines.push(m) } as unknown as Console;
  assert.equal(await superadminCommand(s.pool, ['nobody@example.test'], out), 1);
  assert.equal(await superadminCommand(s.pool, ['boss@example.test'], out), 0);

  const orgs = await call('GET', '/v1/admin/organizations', boss.token);
  assert.equal(orgs.status, 200);
  assert.equal((await call('GET', '/v1/admin/organizations', customer.token)).status, 404);
  const org = (await call('POST', '/v1/organizations', customer.token, { name: 'Shop' })).body.id as string;

  // Products are a closed list; entitlements follow.
  assert.equal((await call('PATCH', `/v1/admin/organizations/${org}`, boss.token, { products: ['root'] })).status, 400);
  const upd = await call('PATCH', `/v1/admin/organizations/${org}`, boss.token, {
    products: ['security.sentinel_console'],
  });
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  assert.deepEqual((await call('GET', `/v1/organizations/${org}`, customer.token)).body.entitlements, [
    'security.sentinel_console',
  ]);
  assert.equal((await call('PATCH', `/v1/admin/organizations/${org}`, customer.token, { products: [] })).status, 404);

  const reg = await call('PATCH', '/v1/admin/regions/fi', boss.token, { status: 'open', location: 'Helsinki' });
  assert.equal(reg.status, 200);
  assert.equal((await call('PATCH', '/v1/admin/regions/fi', boss.token, { status: 'everywhere' })).status, 400);
  await call('PATCH', '/v1/admin/regions/fi', boss.token, { status: 'planned' });

  const audit = (await call('GET', '/v1/admin/audit', boss.token)).body.entries as { action: string }[];
  for (const a of [
    'admin.superadmin.grant',
    'admin.organization.update',
    'admin.region.update',
    'organization.create',
    'account.signup',
  ])
    assert.ok(
      audit.some((e) => e.action === a),
      a,
    );
  assert.equal(await superadminCommand(s.pool, ['boss@example.test', '--remove'], out), 0);
  assert.equal((await call('GET', '/v1/admin/organizations', boss.token)).status, 404);
});

test('the control database is separate, and migrations are idempotent', async () => {
  assert.throws(() => controlConfig({ CONTROL_PUBLIC_URL: 'https://c.test' }), /CONTROL_DATABASE_URL is required/);
  assert.throws(
    () =>
      controlConfig({
        CONTROL_DATABASE_URL: 'postgres://u@db:5432/bauta',
        DATABASE_URL: 'postgres://other@db/bauta',
        CONTROL_PUBLIC_URL: 'https://c.test',
      }),
    /its own database/,
  );
  assert.equal(
    controlConfig({
      CONTROL_DATABASE_URL: 'postgres://u@db/control',
      DATABASE_URL: 'postgres://u@db/bauta',
      CONTROL_PUBLIC_URL: 'https://c.test',
    }).port,
    8100,
  );
  assert.equal(await migrateControl(s.pool), 0);
  // No customer data or project secrets: the schema has no column for them.
  const { rows } = await s.pool.query(
    `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'control'
      AND column_name ~ '(secret|service_key|jwt|anon_key|database_url|db_password)'`,
  );
  assert.deepEqual(rows, []);
});
