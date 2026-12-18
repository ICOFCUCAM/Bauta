import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
const SRC = 'bauta_test_pipelines';
const DEST = 'bauta_test_pipelines_dest';
const url = new URL(ADMIN_URL);
let s: Server;
let service: string;
let dest: pg.Client;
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
const dropSlots = (db: string) =>
  adminQuery(
    `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = '${db}' AND NOT active`,
  );

before(async () => {
  logical = (await adminQuery(`SHOW wal_level`)).rows[0].wal_level === 'logical';
  if (!logical) return;
  await dropSlots(SRC);
  await adminQuery(`DROP DATABASE IF EXISTS ${DEST} WITH (FORCE)`);
  await adminQuery(`CREATE DATABASE ${DEST}`);
  dest = new pg.Client({ connectionString: Object.assign(new URL(ADMIN_URL), { pathname: `/${DEST}` }).toString() });
  await dest.connect();
  s = await freshServer(SRC, { WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true' });
  s.pipelines.pollMs = 100;
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.orders (id int PRIMARY KEY, customer text NOT NULL, total numeric(10,2), paid boolean DEFAULT false);
    INSERT INTO public.orders SELECT g, 'customer ' || g, g * 1.5, g % 2 = 0 FROM generate_series(1, 2500) g;
    CREATE TABLE public.items (order_id int, line int, sku text, PRIMARY KEY (order_id, line));
    INSERT INTO public.items VALUES (1, 1, 'a'), (1, 2, 'b');
    CREATE TABLE public.notes (body text);
    CREATE TABLE public.private_stuff (id int PRIMARY KEY);
    CREATE PUBLICATION shop FOR TABLE public.orders, public.items, public.notes;`);
});

after(async () => {
  if (!logical) return;
  await s?.close();
  await dest?.end();
  await dropSlots(SRC);
  await adminQuery(`DROP DATABASE IF EXISTS ${DEST} WITH (FORCE)`);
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
async function until<T>(what: string, fn: () => Promise<T | undefined | false>, ms = 30_000): Promise<T> {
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
    await new Promise((r) => setTimeout(r, 100));
  }
}
const destRows = async (sql: string) => (await dest.query(sql)).rows;
const sameAsSource = async (table: string, order: string) => {
  const a = (await s.ctx.db.query(`SELECT * FROM public.${table} ORDER BY ${order}`)).rows;
  const b = await destRows(`SELECT * FROM copy.${table} ORDER BY ${order}`);
  return JSON.stringify(a) === JSON.stringify(b);
};

test('requirements are reported, and a pipeline is refused without a publication or a reachable destination', async (t) => {
  if (!logical) return t.skip('wal_level is not logical on the test server');
  const r = await call('GET', '/admin/v1/pipelines/requirements');
  assert.equal(r.json.ready, true, JSON.stringify(r.json));
  assert.ok(r.json.publications.some((p: any) => p.name === 'shop' && p.tables === 3));
  const noPub = await call('POST', '/admin/v1/pipelines', {
    name: 'x',
    publication: 'nope',
    destination: { type: 'http', url: 'http://127.0.0.1:1/' },
  });
  assert.equal(noPub.status, 400);
  const badDb = await call('POST', '/admin/v1/pipelines', {
    name: 'x',
    publication: 'shop',
    destination: { type: 'postgres', host: url.hostname, port: url.port, dbname: 'no_such_db', user: 'postgres' },
  });
  assert.equal(badDb.status, 400);
  assert.match(badDb.json.message, /no_such_db/);
  // This database as its own destination, in the same schema, would loop.
  const loop = await call('POST', '/admin/v1/pipelines', {
    name: 'x',
    publication: 'shop',
    destination: { type: 'postgres', host: url.hostname, port: url.port, dbname: SRC, user: 'postgres' },
  });
  assert.equal(loop.status, 400);
});

test('to PostgreSQL: copy, then every change in order; new columns; pause; survive a restart; resync; delete', async (t) => {
  if (!logical) return t.skip('wal_level is not logical on the test server');
  const created = await call('POST', '/admin/v1/pipelines', {
    name: 'to-warehouse',
    publication: 'shop',
    batch_size: 50,
    destination: {
      type: 'postgres',
      host: url.hostname,
      port: url.port || '5432',
      dbname: DEST,
      user: decodeURIComponent(url.username) || 'postgres',
      sslmode: 'disable',
      schema: 'copy',
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.id;
  const get = async () => (await call('GET', `/admin/v1/pipelines/${id}`)).json;

  // The initial copy, in chunks; the table without a primary key is reported, not copied.
  const p = await until('the copy', async () => {
    const x = await get();
    return x.status === 'streaming' && x.tables.every((t: any) => t.state !== 'copying') && x;
  });
  assert.deepEqual(
    p.tables.map((t: any) => [t.name, t.state, t.rows_copied]),
    [
      ['items', 'ready', 2],
      ['notes', 'error', 0],
      ['orders', 'ready', 2500],
    ],
  );
  assert.match(p.tables[1].error, /primary key/);
  assert.equal((await destRows(`SELECT count(*)::int AS n FROM copy.orders`))[0].n, 2500);
  assert.ok(await sameAsSource('orders', 'id'));

  // Changes: insert, update, delete, a changed key, a composite key, several in one transaction.
  await s.ctx.db.query(`
    INSERT INTO public.orders VALUES (9001, 'new', 10, true);
    UPDATE public.orders SET total = 0, paid = true WHERE id <= 100;
    DELETE FROM public.orders WHERE id BETWEEN 200 AND 299;
    UPDATE public.orders SET id = 9002 WHERE id = 5;
    BEGIN; INSERT INTO public.items VALUES (2, 1, 'c'); UPDATE public.items SET sku = 'z' WHERE order_id = 1; COMMIT;
    INSERT INTO public.notes VALUES ('not sent');
    INSERT INTO public.private_stuff VALUES (1);`);
  await until('the changes', () => sameAsSource('orders', 'id'));
  await until('composite keys', () => sameAsSource('items', 'order_id, line'));
  assert.equal((await destRows(`SELECT to_regclass('copy.private_stuff') AS t`))[0].t, null);
  const after1 = await get();
  assert.ok(after1.changes_delivered >= 1 + 100 + 100 + 1 + 3, String(after1.changes_delivered));

  // A column added on the source appears at the destination.
  await s.ctx.db.query(
    `ALTER TABLE public.orders ADD COLUMN note text; UPDATE public.orders SET note = 'hi' WHERE id = 1;`,
  );
  await until(
    'the new column',
    async () => (await destRows(`SELECT note FROM copy.orders WHERE id = 1`))[0]?.note === 'hi',
  );

  // Paused: changes wait in the slot (the lag grows), then arrive on resume.
  assert.equal((await call('POST', `/admin/v1/pipelines/${id}/pause`)).json.status, 'paused');
  await s.ctx.db.query(`UPDATE public.orders SET customer = 'while paused' WHERE id = 7`);
  await new Promise((r) => setTimeout(r, 500));
  assert.notEqual((await destRows(`SELECT customer FROM copy.orders WHERE id = 7`))[0].customer, 'while paused');
  assert.ok((await get()).lag_bytes > 0);
  await call('POST', `/admin/v1/pipelines/${id}/resume`);
  await until('the paused change', () => sameAsSource('orders', 'id'));

  // A server stopping mid-stream loses nothing: another one picks up from the slot.
  await s.pipelines.stop();
  await s.ctx.db.query(`UPDATE public.orders SET customer = 'while down' WHERE id BETWEEN 10 AND 20`);
  const { PipelineManager } = await import('../../src/pipelines/index.js');
  const other = new PipelineManager(s.ctx);
  other.pollMs = 100;
  await other.sync();
  try {
    await until('the restart', () => sameAsSource('orders', 'id'));

    // TRUNCATE is sent too.
    await s.ctx.db.query(`TRUNCATE public.items`);
    await until('the truncate', async () => (await destRows(`SELECT count(*)::int AS n FROM copy.items`))[0].n === 0);

    // A resync starts over from a fresh copy; with truncate, rows removed meanwhile go too.
    await dest.query(`INSERT INTO copy.orders (id, customer) VALUES (777777, 'stray')`);
    const rs = await call('POST', `/admin/v1/pipelines/${id}/resync`, { truncate: true });
    assert.equal(rs.status, 200, JSON.stringify(rs.json));
    await other.sync();
    await until('the resync', async () => (await get()).status === 'streaming' && sameAsSource('orders', 'id'));

    const log = (await get()).log.map((l: any) => l.message);
    assert.ok(log.some((m: string) => /Copied 2500 rows of public\.orders/.test(m)));
    assert.ok(log.some((m: string) => /public\.notes: .*primary key/.test(m)));

    // The same story, and every batch, is in the logs explorer (service "pipelines").
    await s.ctx.telemetry!.flush();
    const events = (
      await s.ctx.db.query(
        `SELECT event, level, duration_ms, data FROM bauta.logs WHERE service = 'pipelines' AND data->>'pipeline_id' = $1 ORDER BY id`,
        [id],
      )
    ).rows;
    const kinds = new Set(events.map((e) => e.event));
    for (const k of [
      'pipeline.created',
      'pipeline.started',
      'pipeline.slot_created',
      'pipeline.copy_done',
      'pipeline.table_error',
      'pipeline.status',
      'pipeline.batch',
      'pipeline.paused',
      'pipeline.resumed',
      'pipeline.resync',
    ])
      assert.ok(kinds.has(k), `${k} in ${[...kinds].join(', ')}`);
    const batch = events.find((e) => e.event === 'pipeline.batch');
    assert.ok(batch.data.changes > 0 && batch.data.transactions > 0 && batch.duration_ms !== null);
    assert.ok(
      events.every((e) => e.data.pipeline),
      'each entry names the pipeline',
    );
    const sql = await call('POST', '/admin/v1/logs/sql', {
      sql: `select count(*)::int as n from pipeline_logs where event = 'pipeline.batch'`,
      range: '24h',
    });
    assert.equal(sql.status, 200, JSON.stringify(sql.json));
    assert.ok(sql.json.rows[0].n > 0);
  } finally {
    await other.stop();
  }
  const slot = (await get()).slot_name;
  assert.equal((await call('DELETE', `/admin/v1/pipelines/${id}`)).status, 204);
  assert.equal((await s.ctx.db.query(`SELECT 1 FROM pg_replication_slots WHERE slot_name = $1`, [slot])).rowCount, 0);
});

test('to an HTTP endpoint: signed snapshots and transactions, retried with the same key until accepted', async (t) => {
  if (!logical) return t.skip('wal_level is not logical on the test server');
  // A fresh manager (the previous test stopped the server's own).
  const { PipelineManager } = await import('../../src/pipelines/index.js');
  const m = new PipelineManager(s.ctx);
  m.pollMs = 100;
  const got: { body: any; headers: Record<string, string | string[] | undefined>; raw: string }[] = [];
  let failNext = 0;
  const server: HttpServer = createHttp((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      if (failNext > 0) {
        failNext--;
        res.statusCode = 503;
        return res.end();
      }
      got.push({ body: JSON.parse(raw), headers: req.headers, raw });
      res.end('ok');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  await s.ctx.db
    .query(`CREATE TABLE public.events (id serial PRIMARY KEY, kind text, data jsonb, at timestamptz DEFAULT now());
                        INSERT INTO public.events (kind, data) VALUES ('signup', '{"plan":"pro"}');
                        CREATE PUBLICATION feed FOR TABLE public.events;`);
  try {
    const created = await call('POST', '/admin/v1/pipelines', {
      name: 'to-endpoint',
      publication: 'feed',
      destination: {
        type: 'http',
        url: `http://127.0.0.1:${(server.address() as { port: number }).port}/ingest`,
        headers: { 'x-team': 'data' },
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const secret = created.json.signing_secret;
    assert.match(secret, /^pps_/);
    assert.equal((await call('GET', `/admin/v1/pipelines/${created.json.id}`)).json.signing_secret, undefined);
    await m.sync();
    const snap = await until('the snapshot', async () => got.find((g) => g.body.snapshot));
    assert.deepEqual(
      snap.body.snapshot.rows.map((r: any) => [r.id, r.kind, r.data]),
      [[1, 'signup', { plan: 'pro' }]],
    );
    assert.equal(snap.headers['x-team'], 'data');
    const [ts, sig] = String(snap.headers['x-bauta-signature']).split(',');
    const tnum = Number(ts.slice(2));
    assert.equal(sig.slice(3), createHmac('sha256', secret).update(`${tnum}.${snap.raw}`).digest('hex'));

    // The endpoint fails twice; the same batch comes again with the same key.
    failNext = 2;
    await s.ctx.db
      .query(`BEGIN; INSERT INTO public.events (kind) VALUES ('login'); UPDATE public.events SET kind = 'upgrade' WHERE id = 1;
                          DELETE FROM public.events WHERE id = 1; COMMIT;`);
    const tx = await until('the transaction', async () => got.find((g) => g.body.transactions), 40_000);
    assert.equal(tx.body.transactions.length, 1);
    assert.deepEqual(
      tx.body.transactions[0].changes.map((c: any) => [c.op, c.table, c.record?.kind ?? c.old_record?.id]),
      [
        ['insert', 'events', 'login'],
        ['update', 'events', 'upgrade'],
        ['delete', 'events', 1],
      ],
    );
    const p = (await call('GET', `/admin/v1/pipelines/${created.json.id}`)).json;
    assert.ok(p.log.some((l: any) => l.level === 'error' && /503/.test(l.message)));
    assert.equal(got.filter((g) => g.body.transactions).length, 1);
    assert.equal((await call('DELETE', `/admin/v1/pipelines/${created.json.id}`)).status, 204);
  } finally {
    await m.stop();
    server.close();
  }
});
