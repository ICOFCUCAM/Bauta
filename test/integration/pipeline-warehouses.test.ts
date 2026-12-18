import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import { importSPKI, jwtVerify } from 'jose';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { readAvro } from '../../src/pipelines/avro.js';
import { readParquet } from '../../src/pipelines/parquet.js';
import { freshServer } from './helpers.js';

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
const SRC = 'bauta_test_pipeline_wh';
let s: Server;
let service: string;
let logical = false;

async function adminQuery(sql: string) {
  const c = new pg.Client({ connectionString: ADMIN_URL });
  await c.connect();
  try {
    return await c.query(sql);
  } finally {
    await c.end();
  }
}
const dropSlots = () =>
  adminQuery(
    `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = '${SRC}' AND NOT active`,
  );

// ---------------------------------------------------------------------------- a stand-in for BigQuery

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const serviceAccount = {
  type: 'service_account',
  project_id: 'acme-analytics',
  client_email: 'pipelines@acme-analytics.iam.gserviceaccount.com',
  private_key: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};
let bq: HttpServer;
let bqUrl = '';
const bqState = {
  tokens: 0,
  datasets: new Map<string, any>(),
  tables: new Map<string, any>(),
  rows: new Map<string, any[]>(),
  insertIds: new Set<string>(),
  calls: [] as string[],
};

async function startBigQuery() {
  const pub = await importSPKI(keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), 'RS256');
  bq = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const u = new URL(req.url!, 'http://x');
    bqState.calls.push(`${req.method} ${u.pathname}`);
    if (u.pathname === '/token') {
      const form = new URLSearchParams(raw);
      try {
        const { payload } = await jwtVerify(form.get('assertion')!, pub, { audience: `${bqUrl}/token` });
        assert.equal(payload.iss, serviceAccount.client_email);
        assert.equal(payload.scope, 'https://www.googleapis.com/auth/bigquery');
      } catch (e) {
        return send(400, { error: 'invalid_grant', error_description: (e as Error).message });
      }
      bqState.tokens++;
      return send(200, { access_token: 'ya29.test', expires_in: 3600, token_type: 'Bearer' });
    }
    if (req.headers.authorization !== 'Bearer ya29.test') return send(401, { error: { message: 'no token' } });
    const m =
      /^\/bigquery\/v2\/projects\/([^/]+)(?:\/datasets(?:\/([^/]+)(?:\/tables(?:\/([^/]+)(\/insertAll)?)?)?)?)?$/.exec(
        u.pathname,
      );
    if (!m) return send(404, { error: { message: 'not found' } });
    const [, project, dataset, table, insert] = m.map((x) => (x === undefined ? x : decodeURIComponent(x)));
    if (project !== 'acme-analytics') return send(403, { error: { message: 'wrong project' } });
    const body = raw ? JSON.parse(raw) : undefined;
    if (!dataset) {
      if (req.method !== 'POST') return send(405, {});
      const id = body.datasetReference.datasetId;
      if (bqState.datasets.has(id)) return send(409, { error: { message: 'Already Exists' } });
      bqState.datasets.set(id, body);
      return send(200, body);
    }
    if (!bqState.datasets.has(dataset)) return send(404, { error: { message: `Not found: Dataset ${dataset}` } });
    if (table === undefined) {
      if (req.method === 'GET') return send(200, bqState.datasets.get(dataset));
      if (req.method !== 'POST') return send(405, {});
    }
    const key = `${dataset}.${table ?? body.tableReference.tableId}`;
    if (insert) {
      const t = bqState.tables.get(key);
      if (!t) return send(404, { error: { message: `Not found: Table ${key}` } });
      const names = new Set(t.schema.fields.map((f: any) => f.name));
      const insertErrors: any[] = [];
      body.rows.forEach((r: any, index: number) => {
        const unknown = Object.keys(r.json).filter((k) => !names.has(k));
        if (unknown.length)
          insertErrors.push({ index, errors: [{ reason: 'invalid', message: `no such field: ${unknown[0]}` }] });
      });
      if (insertErrors.length) return send(200, { insertErrors });
      const rows = bqState.rows.get(key) ?? [];
      for (const r of body.rows) {
        if (bqState.insertIds.has(`${key}:${r.insertId}`)) continue;
        bqState.insertIds.add(`${key}:${r.insertId}`);
        rows.push(r.json);
      }
      bqState.rows.set(key, rows);
      return send(200, { kind: 'bigquery#tableDataInsertAllResponse' });
    }
    if (req.method === 'GET')
      return bqState.tables.has(key)
        ? send(200, bqState.tables.get(key))
        : send(404, { error: { message: 'Not found' } });
    if (req.method === 'POST') {
      if (bqState.tables.has(key)) return send(409, { error: { message: 'Already Exists' } });
      bqState.tables.set(key, body);
      return send(200, body);
    }
    if (req.method === 'PATCH') {
      bqState.tables.set(key, { ...bqState.tables.get(key), ...body });
      return send(200, bqState.tables.get(key));
    }
    if (req.method === 'PUT') {
      bqState.tables.set(key, body);
      return send(200, body);
    }
    send(405, {});
  });
  await new Promise<void>((r) => bq.listen(0, '127.0.0.1', () => r()));
  bqUrl = `http://127.0.0.1:${(bq.address() as { port: number }).port}`;
}

before(async () => {
  logical = (await adminQuery(`SHOW wal_level`)).rows[0].wal_level === 'logical';
  if (!logical) return;
  await dropSlots();
  await startBigQuery();
  s = await freshServer(SRC, {});
  s.pipelines.pollMs = 100;
  s.ctx.cfg.bigqueryApiUrl = bqUrl;
  s.ctx.cfg.googleTokenUrl = `${bqUrl}/token`;
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TYPE public.mood AS ENUM ('happy', 'sad');
    CREATE TABLE public.orders (
      id int PRIMARY KEY, customer text NOT NULL, total numeric(10,2), paid boolean DEFAULT false,
      placed timestamptz, due date, at_time time, local_ts timestamp, ratio double precision, small real,
      big bigint, ref uuid, blob bytea, meta jsonb, mood public.mood, notes text, amount numeric);
    INSERT INTO public.orders
      SELECT g, 'customer ' || g, g * 1.5, g % 2 = 0, '2024-05-01 10:00:00+02'::timestamptz + g * interval '1 hour',
             DATE '2024-01-01' + g, TIME '08:30:00.25', TIMESTAMP '2024-03-03 03:03:03.000003', g / 3.0, 0.5, 9007199254740993 + g,
             'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '\\xdeadbeef', jsonb_build_object('g', g), 'happy', NULL, 12345678901234567890.123
        FROM generate_series(1, 1200) g;
    CREATE TABLE public.items (order_id int, line int, sku text, PRIMARY KEY (order_id, line));
    INSERT INTO public.items VALUES (1, 1, 'a'), (1, 2, 'b');
    CREATE TABLE public.nokey (body text);
    CREATE PUBLICATION lake FOR TABLE public.orders, public.items, public.nokey;
    CREATE PUBLICATION bq FOR TABLE public.orders, public.items;`);
});

after(async () => {
  if (!logical) return;
  await s?.close();
  bq?.close();
  await dropSlots();
});

const call = async (method: string, path: string, body?: unknown) => {
  const r = await s.app.inject({
    method: method as 'GET',
    url: path,
    headers: { apikey: service, ...(body !== undefined && { 'content-type': 'application/json' }) },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.statusCode, json: r.body ? JSON.parse(r.body) : null };
};
async function until<T>(what: string, fn: () => Promise<T | undefined | false>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}${last ? `: ${(last as Error).message}` : ''}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

// ---------------------------------------------------------------------------- reading an analytics table back

async function file(bucket: string, location: string) {
  const name = location.replace(`s3://${bucket}/`, '');
  const o = (await s.ctx.db.query(`SELECT * FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [bucket, name]))
    .rows[0];
  assert.ok(o, `missing ${location}`);
  return (await s.pipelines.storage!.engine.readAll(o))!;
}

/** Every row of the table's current snapshot, read through its manifest list, manifests and data files. */
async function icebergRows(bucket: string, ns: string, table: string) {
  const t = await s.pipelines.storage!.catalog.table(bucket, [ns], table);
  assert.ok(t, `no table ${ns}.${table}`);
  const m = t.metadata;
  const snap = m.snapshots.find((x) => String(x['snapshot-id']) === String(m['current-snapshot-id']));
  if (!snap) return { rows: [] as Record<string, any>[], meta: m, manifests: [] as any[], snap };
  const list = readAvro(await file(bucket, String(snap['manifest-list'])));
  const rows: Record<string, any>[] = [];
  for (const mf of list.records as any[]) {
    const man = readAvro(await file(bucket, mf.manifest_path));
    assert.equal(man.metadata['format-version'], '2');
    for (const e of man.records as any[]) {
      if (e.status === 2) continue;
      const pq = readParquet(await file(bucket, e.data_file.file_path));
      assert.equal(BigInt(pq.rows.length), e.data_file.record_count);
      rows.push(...pq.rows);
    }
  }
  return { rows, meta: m, manifests: list.records as any[], snap };
}

/** The current state from a changelog: the latest row per key after the last truncate, without deletes. */
function currentState(rows: Record<string, any>[], key: (r: any) => string) {
  const lsn = (r: any) => BigInt(r._bauta_lsn);
  const cut = rows.filter((r) => String(r._bauta_op) === 'truncate').reduce((a, r) => (lsn(r) > a ? lsn(r) : a), -1n);
  const latest = new Map<string, any>();
  for (const r of rows) {
    if (String(r._bauta_op) === 'truncate' || lsn(r) <= cut) continue;
    const k = key(r);
    const p = latest.get(k);
    if (!p || lsn(r) > lsn(p) || (lsn(r) === lsn(p) && r._bauta_seq > p._bauta_seq)) latest.set(k, r);
  }
  return [...latest.values()].filter((r) => String(r._bauta_op) !== 'delete');
}
const text = (v: unknown): any => (Buffer.isBuffer(v) ? v.toString('utf8') : v);

// ---------------------------------------------------------------------------- tests

test('warehouse destinations are checked before anything is created', async (t) => {
  if (!logical) return t.skip('wal_level is not logical on the test server');
  const noBucket = await call('POST', '/admin/v1/pipelines', {
    name: 'x',
    publication: 'lake',
    destination: { type: 'analytics_bucket', bucket: 'nope' },
  });
  assert.equal(noBucket.status, 400);
  assert.match(noBucket.json.message, /No analytics bucket named nope/);
  const badKey = await call('POST', '/admin/v1/pipelines', {
    name: 'x',
    publication: 'bq',
    destination: { type: 'bigquery', dataset: 'd', service_account: '{"client_email": 1}' },
  });
  assert.equal(badKey.status, 400);
  assert.match(badKey.json.message, /client_email and private_key/);
  const wrongKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
    type: 'pkcs8',
    format: 'pem',
  });
  const refused = await call('POST', '/admin/v1/pipelines', {
    name: 'x',
    publication: 'bq',
    destination: { type: 'bigquery', dataset: 'd', service_account: { ...serviceAccount, private_key: wrongKey } },
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.json.code, 'destination_unreachable');
  assert.match(refused.json.message, /Google refused the service account/);
  const flush = await call('POST', '/admin/v1/pipelines', {
    name: 'x',
    publication: 'bq',
    destination: { type: 'bigquery', dataset: 'd', service_account: serviceAccount, flush_interval_s: 99999 },
  });
  assert.equal(flush.status, 400);
  assert.equal((await call('GET', '/admin/v1/pipelines')).json.length, 0);
});

test('an analytics bucket gets an Iceberg changelog per table that follows every change', async (t) => {
  if (!logical) return t.skip('wal_level is not logical on the test server');
  assert.equal((await call('POST', '/admin/v1/storage/analytics-buckets', { name: 'lake' })).status, 201);
  const c = await call('POST', '/admin/v1/pipelines', {
    name: 'to-lake',
    publication: 'lake',
    destination: { type: 'analytics_bucket', bucket: 'lake', flush_interval_s: 0 },
  });
  assert.equal(c.status, 201, JSON.stringify(c.json));
  assert.deepEqual(
    { ...c.json.destination },
    {
      type: 'analytics_bucket',
      bucket: 'lake',
      namespace: 'to_lake',
      flush_interval_s: 0,
      snapshot_retention_hours: 24,
    },
  );
  const id = c.json.id;
  // The initial copy, then streaming; the table without a key is set aside.
  const p = await until('the copy', async () => {
    const d = (await call('GET', `/admin/v1/pipelines/${id}`)).json;
    return d.tables.filter((x: any) => x.state === 'ready').length === 2 && d;
  });
  const nokey = p.tables.find((x: any) => x.name === 'nokey');
  assert.equal(nokey.state, 'error');
  assert.match(nokey.error, /no primary key/);

  const ns = 'to_lake';
  let r = await icebergRows('lake', ns, 'public_orders_changelog');
  assert.equal(r.rows.length, 1200);
  assert.equal(r.meta.properties['bauta.source'], 'public.orders');
  const schema = r.meta.schemas.find((x: any) => x['schema-id'] === r.meta['current-schema-id'])!;
  const types = Object.fromEntries(schema.fields.map((f: any) => [f.name, f.type]));
  assert.deepEqual(types, {
    id: 'int',
    customer: 'string',
    total: 'decimal(10, 2)',
    paid: 'boolean',
    placed: 'timestamptz',
    due: 'date',
    at_time: 'time',
    local_ts: 'timestamp',
    ratio: 'double',
    small: 'float',
    big: 'long',
    ref: 'uuid',
    blob: 'binary',
    meta: 'string',
    mood: 'string',
    notes: 'string',
    amount: 'string',
    _bauta_op: 'string',
    _bauta_lsn: 'long',
    _bauta_seq: 'int',
    _bauta_committed_at: 'timestamptz',
  });
  const first = r.rows.find((x) => x.id === 1)!;
  assert.equal(text(first._bauta_op), 'copy');
  assert.equal(first.total, 150n); // 1.50 at scale 2
  assert.equal(first.placed, BigInt(Date.parse('2024-05-01T09:00:00Z')) * 1000n);
  assert.equal(first.due, 19724); // 2024-01-02
  assert.equal(first.at_time, (8n * 3600n + 30n * 60n) * 1_000_000n + 250_000n);
  assert.equal(first.local_ts, BigInt(Date.parse('2024-03-03T03:03:03Z')) * 1000n + 3n);
  assert.equal(first.big, 9007199254740994n);
  assert.equal(first.ref.toString('hex'), 'a0eebc999c0b4ef8bb6d6bb9bd380a11');
  assert.equal(first.blob.toString('hex'), 'deadbeef');
  assert.equal(text(first.meta), '{"g": 1}');
  assert.equal(text(first.amount), '12345678901234567890.123');
  assert.equal(first.notes, null);

  // Every kind of change, a key change and a large value an update leaves out.
  const big = 'x'.repeat(200_000);
  await s.ctx.db.query(`
    INSERT INTO public.orders (id, customer, total) VALUES (5000, 'new', 9.99);
    UPDATE public.orders SET notes = '${big}' WHERE id = 2;
    UPDATE public.orders SET paid = true WHERE id = 2;
    DELETE FROM public.orders WHERE id = 3;
    UPDATE public.orders SET id = 6000 WHERE id = 4;
    INSERT INTO public.items VALUES (2, 1, 'c');`);
  r = await until('the changes', async () => {
    const x = await icebergRows('lake', ns, 'public_orders_changelog');
    return x.rows.length >= 1206 && x;
  });
  const rows = r.rows;
  const ops = rows.filter((x) => text(x._bauta_op) !== 'copy').map((x) => `${text(x._bauta_op)}:${x.id}`);
  assert.deepEqual(ops.sort(), ['delete:3', 'delete:4', 'insert:5000', 'update:2', 'update:2', 'update:6000'].sort());
  const paidUpdate = rows.find((x) => text(x._bauta_op) === 'update' && x.id === 2 && x.paid === true)!;
  assert.equal(text(paidUpdate.notes)?.length, 200_000, 'the unchanged large value is filled in');
  assert.ok(BigInt((r.snap!.summary as Record<string, string>)['bauta.lsn']) > 0n);
  const state = currentState(rows, (x) => String(x.id));
  const src = (await s.ctx.db.query(`SELECT id, paid, customer FROM public.orders ORDER BY id`)).rows;
  assert.deepEqual(
    state.map((x) => ({ id: x.id, paid: x.paid, customer: text(x.customer) })).sort((a, b) => a.id - b.id),
    src,
  );

  // Schema changes: a new column appears; widening an int keeps the field id.
  await s.ctx.db
    .query(`ALTER TABLE public.items ADD COLUMN qty int; ALTER TABLE public.items ALTER COLUMN line TYPE bigint;
                        INSERT INTO public.items VALUES (3, 1, 'd', 7)`);
  const items = await until('the new column', async () => {
    const x = await icebergRows('lake', ns, 'public_items_changelog');
    return x.rows.some((y) => y.qty === 7) && x;
  });
  const isch = items.meta.schemas.find((x: any) => x['schema-id'] === items.meta['current-schema-id'])!;
  const line = isch.fields.find((f: any) => f.name === 'line')!;
  assert.equal(line.type, 'long');
  assert.equal(line.id, items.meta.schemas[0].fields.find((f: any) => f.name === 'line')!.id);

  // A truncate is a marker: the current state is empty, the history stays.
  await s.ctx.db.query(`TRUNCATE public.items`);
  const afterTruncate = await until('the truncate', async () => {
    const x = await icebergRows('lake', ns, 'public_items_changelog');
    return x.rows.some((y) => text(y._bauta_op) === 'truncate') && x;
  });
  assert.equal(currentState(afterTruncate.rows, (x) => `${x.order_id}/${x.line}`).length, 0);
  assert.ok(afterTruncate.rows.length > 4);

  // Per-table metrics and the column mapping.
  const d = (await call('GET', `/admin/v1/pipelines/${id}`)).json;
  const ot = d.tables.find((x: any) => x.name === 'orders');
  assert.deepEqual([ot.inserts, ot.updates, ot.deletes], [1, 3, 1]);
  assert.ok(ot.last_commit_at && ot.last_delivered_at && ot.lag_ms >= 0);
  assert.equal(ot.destination.changelog, 'to_lake.public_orders_changelog');
  assert.deepEqual(
    ot.destination.columns.find((x: any) => x.name === 'total'),
    { name: 'total', source_type: 'numeric(10,2)', destination_name: 'total', destination_type: 'decimal(10, 2)' },
  );
  assert.equal(d.tables.find((x: any) => x.name === 'items').truncates, 1);

  // Many small commits: pipelines merge their manifests so reads stay fast, and clean up after.
  for (let i = 0; i < 18; i++) {
    await s.ctx.db.query(`INSERT INTO public.items VALUES (100, ${i}, 'm')`);
    await until(`commit ${i}`, async () => {
      const x = await icebergRows('lake', ns, 'public_items_changelog');
      return x.rows.some((y) => y.order_id === 100 && Number(y.line) === i);
    });
  }
  const merged = await icebergRows('lake', ns, 'public_items_changelog');
  assert.ok(merged.manifests.length < 16, `${merged.manifests.length} manifests`);
  assert.equal(merged.rows.filter((y) => y.order_id === 100).length, 18);
  const orphans = await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.pipeline_orphans WHERE pipeline_id = $1`, [
    id,
  ]);
  assert.ok(orphans.rows[0].n >= 16);
  // Old metadata versions are deleted as the log moves on.
  const metaFiles = await s.ctx.db.query(
    `SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = 'lake' AND name LIKE $1 AND name LIKE '%.metadata.json'`,
    [`${merged.meta.location.replace('s3://lake/', '')}/metadata/%`],
  );
  assert.ok(metaFiles.rows[0].n <= 22, `${metaFiles.rows[0].n} metadata files`);

  // A resync that empties the destination writes a truncate marker, then copies again.
  assert.equal((await call('POST', `/admin/v1/pipelines/${id}/resync`, { truncate: true })).status, 200);
  const resynced = await until('the resync', async () => {
    const x = await icebergRows('lake', ns, 'public_orders_changelog');
    const st = currentState(x.rows, (y) => String(y.id));
    return (
      x.rows.some((y) => text(y._bauta_op) === 'truncate') &&
      st.length === src.length &&
      st.every((y) => text(y._bauta_op) === 'copy') &&
      x
    );
  });
  assert.ok(resynced);
  assert.equal((await call('DELETE', `/admin/v1/pipelines/${id}`)).status, 204);
});

test('BigQuery gets a changelog table and a view of the current rows', async (t) => {
  if (!logical) return t.skip('wal_level is not logical on the test server');
  const c = await call('POST', '/admin/v1/pipelines', {
    name: 'to-bq',
    publication: 'bq',
    destination: {
      type: 'bigquery',
      dataset: 'shop',
      location: 'EU',
      service_account: JSON.stringify(serviceAccount),
      flush_interval_s: 0,
    },
  });
  assert.equal(c.status, 201, JSON.stringify(c.json));
  assert.equal(c.json.destination.project_id, 'acme-analytics');
  assert.equal(c.json.destination.client_email, serviceAccount.client_email);
  assert.equal(JSON.stringify(c.json).includes('PRIVATE KEY'), false);
  assert.equal(bqState.datasets.get('shop').location, 'EU');
  const id = c.json.id;
  await until('the copy', async () => (bqState.rows.get('shop.public_orders_changelog')?.length ?? 0) >= 1200);

  const table = bqState.tables.get('shop.public_orders_changelog');
  assert.deepEqual(table.timePartitioning, { type: 'DAY', field: '_bauta_committed_at' });
  assert.deepEqual(table.clustering, { fields: ['id'] });
  const t2 = Object.fromEntries(table.schema.fields.map((f: any) => [f.name, f.type]));
  assert.equal(t2.total, 'NUMERIC');
  assert.equal(t2.amount, 'STRING');
  assert.equal(t2.meta, 'JSON');
  assert.equal(t2.placed, 'TIMESTAMP');
  assert.equal(t2.local_ts, 'DATETIME');
  assert.equal(t2.blob, 'BYTES');
  assert.equal(t2.big, 'INT64');
  const view = bqState.tables.get('shop.public_orders');
  assert.equal(view.view.useLegacySql, false);
  assert.match(view.view.query, /PARTITION BY `id` ORDER BY _bauta_lsn DESC, _bauta_seq DESC/);
  assert.match(view.view.query, /`acme-analytics\.shop\.public_orders_changelog`/);

  const rows = bqState.rows.get('shop.public_orders_changelog')!;
  const one = rows.find((r) => r.id === 1 && r._bauta_op === 'copy');
  assert.equal(one.total, '1.50');
  assert.equal(one.placed, '2024-05-01T09:00:00.000000Z');
  assert.equal(one.due, '2024-01-02');
  assert.equal(one.at_time, '08:30:00.250000');
  assert.equal(one.local_ts, '2024-03-03T03:03:03.000003');
  assert.equal(one.big, '9007199254740994');
  assert.equal(one.blob, Buffer.from('deadbeef', 'hex').toString('base64'));
  assert.equal(one.meta, '{"g": 1}');
  assert.equal(one.ref, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11');

  // A change and a new column (the table is widened and the view rebuilt).
  await s.ctx.db.query(`UPDATE public.orders SET paid = NOT paid WHERE id = 1;
                        ALTER TABLE public.orders ADD COLUMN "Coupon Code" text;
                        UPDATE public.orders SET "Coupon Code" = 'SAVE' WHERE id = 1;
                        DELETE FROM public.orders WHERE id = 5;`);
  await until('the changes', async () =>
    bqState.rows.get('shop.public_orders_changelog')!.some((r) => r.Coupon_Code === 'SAVE'),
  );
  const after = bqState.rows.get('shop.public_orders_changelog')!;
  assert.ok(after.some((r) => r._bauta_op === 'delete' && r.id === 5));
  assert.ok(
    bqState.tables.get('shop.public_orders_changelog').schema.fields.some((f: any) => f.name === 'Coupon_Code'),
  );
  assert.ok(bqState.calls.includes('PUT /bigquery/v2/projects/acme-analytics/datasets/shop/tables/public_orders'));
  assert.ok(bqState.tokens >= 1 && bqState.tokens <= 3, `${bqState.tokens} tokens`);

  const d = (await call('GET', `/admin/v1/pipelines/${id}`)).json;
  const ot = d.tables.find((x: any) => x.name === 'orders');
  assert.equal(ot.destination.current, 'acme-analytics.shop.public_orders');
  assert.equal(ot.destination.columns.find((x: any) => x.name === 'Coupon Code').destination_name, 'Coupon_Code');
  assert.equal(ot.updates, 2);
  assert.equal(ot.deletes, 1);
  assert.equal((await call('DELETE', `/admin/v1/pipelines/${id}`)).status, 204);
});
