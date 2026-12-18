import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { PgUpgrader } from '../../src/ops/pg-upgrade.js';
import { freshServer, newIp } from './helpers.js';

/**
 * Postgres major upgrades (theme 8I): a copy to a newer server, compared table by table. Needs a
 * second, newer server: TEST_UPGRADE_TARGET_URL (e.g. PostgreSQL 17) and its client tools in
 * TEST_UPGRADE_PG_BIN_DIR.
 */
const TARGET = process.env.TEST_UPGRADE_TARGET_URL;
const BIN = process.env.TEST_UPGRADE_PG_BIN_DIR ?? '/usr/lib/postgresql/17/bin';
const skip = !TARGET && 'set TEST_UPGRADE_TARGET_URL to a newer PostgreSQL server';
const BRANCH_DB = 'bauta_test_pg_upgrade_branch_feature';

let s: Server;
let service: string;
const created: string[] = [];

const targetDb = async (name: string) => {
  const c = new pg.Client({ connectionString: TARGET });
  await c.connect();
  for (const d of [name, BRANCH_DB]) await c.query(`DROP DATABASE IF EXISTS ${d} WITH (FORCE)`);
  await c.query(`CREATE DATABASE ${name}`);
  await c.end();
  created.push(name);
  const u = new URL(TARGET!);
  u.pathname = `/${name}`;
  return u.toString();
};
const q = async (url: string, sql: string, params: unknown[] = []) => {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await c.query(sql, params);
  } finally {
    await c.end();
  }
};
const call = (method: string, url: string, payload?: object) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: { apikey: service }, remoteAddress: newIp() });

before(async () => {
  if (skip) return;
  const admin = new pg.Client({ connectionString: process.env.TEST_ADMIN_DATABASE_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${BRANCH_DB} WITH (FORCE)`);
  await admin.end();
  s = await freshServer('bauta_test_pg_upgrade', { PG_BIN_DIR: BIN });
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.orders (id bigserial PRIMARY KEY, customer text NOT NULL, total numeric NOT NULL);
    INSERT INTO public.orders (customer, total) SELECT 'c' || g, g FROM generate_series(1, 2500) g;
    CREATE INDEX orders_customer_idx ON public.orders (customer);
  `);
});

after(async () => {
  if (skip) return;
  // The old database must never be left read-only.
  await s?.ctx.db.query(`ALTER DATABASE bauta_test_pg_upgrade RESET default_transaction_read_only`).catch(() => {});
  await s?.close();
  const c = new pg.Client({ connectionString: TARGET });
  await c.connect();
  for (const d of created) await c.query(`DROP DATABASE IF EXISTS ${d} WITH (FORCE)`).catch(() => {});
  await c.end();
});

test(
  'the check refuses the same server, an older or equal version, and a database that is not empty',
  { skip },
  async () => {
    const same = await call('POST', '/admin/v1/database/upgrade/check', { target_url: process.env.DATABASE_URL });
    const sameChecks = JSON.parse(same.body)
      .checks.filter((c: { level: string }) => c.level === 'block')
      .map((c: { id: string }) => c.id);
    assert.ok(sameChecks.includes('same_server') && sameChecks.includes('version'), same.body);

    const busy = await targetDb('bauta_up_busy');
    await q(busy, `CREATE TABLE leftover (id int)`);
    const r = JSON.parse((await call('POST', '/admin/v1/database/upgrade/check', { target_url: busy })).body);
    assert.equal(r.ready, false);
    assert.ok(r.checks.some((c: { id: string; level: string }) => c.id === 'target_empty' && c.level === 'block'));

    const empty = await targetDb('bauta_up_empty');
    const ok = JSON.parse((await call('POST', '/admin/v1/database/upgrade/check', { target_url: empty })).body);
    assert.equal(ok.ready, true, JSON.stringify(ok.checks));
    assert.ok(ok.checks.some((c: { id: string; title: string }) => c.id === 'version' && /16 → 1[7-9]/.test(c.title)));
    // A refused start says why.
    const refused = await call('POST', '/admin/v1/database/upgrade', { target_url: busy });
    assert.equal(refused.statusCode, 409);
    assert.match(JSON.parse(refused.body).message, /already has 1 table/);
  },
);

test(
  'copy: roles, main and branch databases, read-only meanwhile, every table compared, logs kept',
  { skip },
  async () => {
    const branch = await call('POST', '/admin/v1/branches', { name: 'feature', with_data: true });
    assert.equal(branch.statusCode, 201, branch.body);
    const target = await targetDb('bauta_up_main');
    const start = await call('POST', '/admin/v1/database/upgrade', { target_url: target, read_only: true });
    assert.equal(start.statusCode, 202, start.body);
    const job = JSON.parse(start.body);
    assert.doesNotMatch(start.body, /postgres:\/\/[^:@/]+:[^@*]+@/, 'no password in the job');
    assert.equal(
      (await call('POST', '/admin/v1/database/upgrade', { target_url: target })).statusCode,
      409,
      'one at a time',
    );

    let state: {
      job: {
        status: string;
        databases: { name: string; tables: number; rows: number; mismatches: unknown[] }[];
        next_steps: string[];
        warnings: string[];
        error?: string;
      };
      log: { text: string; next: number };
    };
    let log = '';
    let from = 0;
    for (;;) {
      state = JSON.parse((await call('GET', `/admin/v1/database/upgrade/${job.id}?from=${from}`)).body);
      log += state.log.text;
      from = state.log.next;
      if (state.job.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 300));
    }
    assert.equal(state.job.status, 'succeeded', `${state.job.error}\n${log}`);
    assert.equal(state.job.databases.length, 2);
    for (const d of state.job.databases) assert.deepEqual(d.mismatches, [], d.name);
    const main = state.job.databases[0];
    assert.ok(main.tables > 20 && main.rows >= 2500, JSON.stringify(main));
    assert.match(log, /Copying roles/);
    assert.match(log, /Comparing every table and sequence/);
    assert.match(log, /all equal/);
    assert.ok(state.job.next_steps.some((n) => n.includes('DATABASE_URL')));

    // The data is on the new server, with its sequences and indexes.
    const rows = await q(target, `SELECT count(*)::int AS n, max(id)::int AS m FROM public.orders`);
    assert.deepEqual(rows.rows[0], { n: 2500, m: 2500 });
    assert.equal((await q(target, `SELECT nextval('public.orders_id_seq')::int AS v`)).rows[0].v, 2501);
    assert.equal(
      (await q(target, `SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = 'orders_customer_idx'`)).rows[0].n,
      1,
    );
    assert.equal(
      (await q(target, `SELECT current_setting('server_version_num')::int >= 170000 AS newer`)).rows[0].newer,
      true,
    );
    const tu = new URL(target);
    tu.pathname = `/${BRANCH_DB}`;
    created.push(BRANCH_DB);
    assert.equal((await q(tu.toString(), `SELECT count(*)::int AS n FROM public.orders`)).rows[0].n, 2500);

    // The old database stays read-only until the switch, and can be made writable again.
    const old = process.env.DATABASE_URL!;
    await assert.rejects(q(old, `INSERT INTO public.orders (customer, total) VALUES ('late', 1)`), /read-only/);
    const release = await call('POST', `/admin/v1/database/upgrade/${job.id}/release`);
    assert.equal(release.statusCode, 200, release.body);
    await q(old, `INSERT INTO public.orders (customer, total) VALUES ('late', 1)`);

    const listed = JSON.parse((await call('GET', '/admin/v1/database/upgrade')).body);
    assert.equal(listed.jobs[0].id, job.id);
    assert.equal(listed.server.major, 16);
    const audit = await s.ctx.db.query(`SELECT action FROM bauta.audit_log WHERE target = $1 ORDER BY id`, [job.id]);
    assert.deepEqual(
      audit.rows.map((r) => r.action),
      ['database.upgrade.start', 'database.upgrade.release'],
    );
  },
);

test('a run cut short by a restart is marked failed and the old database made writable again', { skip }, async () => {
  const up = new PgUpgrader({
    databaseUrl: process.env.DATABASE_URL!,
    backups: { dir: process.env.BACKUP_DIR!, pgBinDir: BIN },
  });
  const id = '20261218T120000Z-abcdef';
  await mkdir(`${up.root}/${id}`, { recursive: true });
  await writeFile(
    `${up.root}/${id}/job.json`,
    JSON.stringify({
      id,
      method: 'copy',
      status: 'running',
      step: 'copy:x',
      started_at: new Date().toISOString(),
      by: 't',
      read_only: true,
      read_only_applied: true,
      checks: [],
      databases: [],
      warnings: [],
      next_steps: [],
    }),
  );
  await s.ctx.db.query(`ALTER DATABASE bauta_test_pg_upgrade SET default_transaction_read_only = on`);
  await up.recover();
  const job = await up.get(id);
  assert.equal(job.status, 'failed');
  assert.equal(job.read_only_applied, false);
  const setting = await s.ctx.db.query(
    `SELECT count(*)::int AS n FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase
      WHERE d.datname = 'bauta_test_pg_upgrade' AND 'default_transaction_read_only=on' = ANY (s.setconfig)`,
  );
  assert.equal(setting.rows[0].n, 0);
  assert.equal((await call('GET', '/admin/v1/database/upgrade/not-an-id')).statusCode, 404);
});
