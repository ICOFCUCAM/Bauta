import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { dayPartitions } from '../../src/observability/partitions.js';
import { freshServer } from './helpers.js';

// M3.5: the database server's own work (WAL, checkpoints, I/O, temporary files, transaction ID
// age, dead rows) as sampled metrics, and requests broken down by table, credential and client.
let s: Server;
let key: string;
let anon: string;

before(async () => {
  s = await freshServer('bauta_test_ops_metrics');
  key = await s.ctx.jwt.serviceKey;
  anon = await s.ctx.jwt.anonKey;
  await s.ctx.db.query(
    `CREATE TABLE public.notes (id serial PRIMARY KEY, body text);
     GRANT SELECT, INSERT, UPDATE, DELETE ON public.notes TO anon, authenticated;
     GRANT USAGE ON SEQUENCE public.notes_id_seq TO anon, authenticated;
     ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
     CREATE POLICY anyone ON public.notes FOR ALL USING (true) WITH CHECK (true);
     NOTIFY pgrst, 'reload schema';`,
  );
  await s.ctx.schema.load();
});
after(() => s.close());

const admin = (url: string) => s.app.inject({ url, headers: { apikey: key } });

test('database server metrics: WAL, checkpoints, I/O, temporary files, transaction ID age, dead rows', async () => {
  await s.sampler.sample(); // the first reading of the counters
  // Work for the database: WAL from inserts, dead rows from deletes, a sort that spills to disk.
  // On one connection: a backend reports its statistics at the end of a transaction, but at most
  // once a second, so one more transaction after a pause makes it report the work.
  const c = await s.ctx.db.pool.connect();
  const tempBefore = async () =>
    Number(
      (await c.query(`SELECT temp_bytes FROM pg_stat_database WHERE datname = current_database()`)).rows[0].temp_bytes,
    );
  const before = await tempBefore();
  try {
    await c.query(
      `CREATE TABLE public.churn AS SELECT g AS id, repeat('x', 200) AS pad FROM generate_series(1, 20000) g`,
    );
    await c.query(`DELETE FROM public.churn WHERE id % 2 = 0`);
    await c.query(
      `SET work_mem = '64kB'; SELECT count(*) FROM (SELECT pad FROM public.churn ORDER BY md5(pad || id)) x; RESET work_mem`,
    );
    await new Promise((r) => setTimeout(r, 1100));
    await c.query('SELECT 1');
    // Postgres 14 passes statistics on through a collector process: wait until they arrive.
    for (let i = 0; i < 50 && (await tempBefore()) <= before; i++) {
      await new Promise((r) => setTimeout(r, 200));
      await c.query(`SELECT pg_stat_clear_snapshot()`);
    }
  } finally {
    c.release();
  }
  // The project-wide sample is taken at most once in 50 seconds (by any server): forget the first.
  await s.ctx.db.query(`DELETE FROM bauta.metric_points WHERE node = 'project'`);
  const points = await s.sampler.sample();
  const v = (n: string) => points.find((p) => p.name === n)?.value;
  assert.ok((v('db_wal_bytes_per_min') ?? 0) > 1_000_000, `wal ${v('db_wal_bytes_per_min')}`);
  assert.ok((v('db_wal_records_per_min') ?? 0) > 10_000);
  assert.equal(typeof v('db_checkpoints_requested_per_min'), 'number');
  assert.ok((v('db_temp_bytes_per_min') ?? 0) > 0, `temp ${v('db_temp_bytes_per_min')}`);
  assert.ok((v('db_temp_files_per_min') ?? 0) >= 1);
  // pg_stat_io is Postgres 16+: on an older server the I/O metrics are left out, not zero.
  const pgVersion = Number((await s.ctx.db.query(`SHOW server_version_num`)).rows[0].server_version_num);
  assert.equal(typeof v('db_io_write_bytes_per_min'), pgVersion >= 160000 ? 'number' : 'undefined');
  const xid = v('db_xid_age')!;
  assert.ok(xid > 0 && xid < 2_000_000_000);
  assert.ok(v('db_xid_wraparound_percent')! >= 0 && v('db_xid_wraparound_percent')! < 100);
  // 10,000 of the 20,000 rows are dead until vacuumed (the statistics may lag behind by a moment).
  assert.ok(v('db_dead_rows_percent')! > 5, `dead ${v('db_dead_rows_percent')}`);
  // On the Database dashboard, and as alert conditions.
  const d = (await admin('/admin/v1/observability/database?range=1h')).json();
  for (const n of [
    'db_wal_bytes_per_min',
    'db_temp_bytes_per_min',
    'db_xid_wraparound_percent',
    'db_dead_rows_percent',
  ])
    assert.ok(n in d.series, n);
  const kinds = (await admin('/admin/v1/alerts/kinds')).json().rules;
  const names = Array.isArray(kinds) ? kinds.map((k: any) => k.kind) : Object.keys(kinds);
  for (const k of ['db_xid_wraparound_percent', 'db_dead_rows_percent', 'db_temp_bytes_per_min'])
    assert.ok(names.includes(k), k);
});

test('requests are broken down by table, credential and client', async () => {
  const rest = (method: 'GET' | 'POST', url: string, apikey: string, ua: string, payload?: object) =>
    s.app.inject({ method, url, headers: { apikey, 'user-agent': ua }, payload });
  for (let i = 0; i < 3; i++)
    assert.equal((await rest('POST', '/rest/v1/notes', anon, 'supabase-js/2.45.0', { body: `n${i}` })).statusCode, 201);
  for (let i = 0; i < 2; i++) assert.equal((await rest('GET', '/rest/v1/notes', key, 'curl/8.5.0')).statusCode, 200);
  // A table that does not exist is not counted.
  assert.equal((await rest('GET', '/rest/v1/no_such_table_x', anon, 'curl/8.5.0')).statusCode, 404);

  const by = async (d: string) => (await admin(`/admin/v1/observability/breakdown?by=${d}&hours=1`)).json();
  const tables = await by('table');
  const notes = tables.find((r: any) => r.value === 'notes');
  assert.equal(notes?.requests, 5, JSON.stringify(tables));
  assert.equal(notes.errors, 0);
  assert.equal(typeof notes.avg_ms, 'number');
  assert.ok(!tables.some((r: any) => r.value === 'no_such_table_x'));

  const keys = await by('key');
  assert.equal(keys.find((r: any) => r.value === 'role:anon')?.requests, 4); // 3 inserts and the 404
  assert.ok(keys.find((r: any) => r.value === 'service_role')?.requests >= 2);

  const clients = await by('client');
  assert.equal(clients.find((r: any) => r.value === 'supabase-js/2')?.requests, 3);
  assert.ok(clients.find((r: any) => r.value === 'curl/8')?.requests >= 3);

  assert.equal((await admin('/admin/v1/observability/breakdown?by=ip')).statusCode, 400);
  // Anyone but an administrator is refused.
  assert.equal(
    (await s.app.inject({ url: '/admin/v1/observability/breakdown', headers: { apikey: anon } })).statusCode,
    403,
  );
  // Split by day (M3.7).
  assert.ok((await dayPartitions(s.ctx.db, 'api_breakdown')).length >= 3);
});
