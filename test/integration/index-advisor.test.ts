import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { filterColumns } from '../../src/observability/indexes.js';
import { freshServer, newIp } from './helpers.js';

/** Workload index advisor (transformation plan, phase C1): suggestions measured in a rolled-back trial. */
let s: Server;
let service: string;
let anon: string;

before(async () => {
  s = await freshServer('bauta_test_index_advisor');
  service = await s.ctx.jwt.serviceKey;
  anon = await s.ctx.jwt.anonKey;
  await s.ctx.db.query(`
    CREATE TABLE public.orders (id bigserial PRIMARY KEY, customer_id int NOT NULL, status text NOT NULL,
                                created_at timestamptz NOT NULL DEFAULT now(), total numeric);
    INSERT INTO public.orders (customer_id, status, created_at, total)
      SELECT g % 5000, (ARRAY['new','paid','shipped','cancelled'])[1 + g % 4], now() - g * interval '1 minute', g
        FROM generate_series(1, 60000) g;
    ANALYZE public.orders;`);
});

after(async () => {
  await s?.close();
});

const call = (method: string, url: string, key: string, payload?: object) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: { apikey: key }, remoteAddress: newIp() });

test('the columns of a scan filter: equality first, then one range', () => {
  const cols = new Set(['customer_id', 'status', 'created_at', 'total']);
  assert.deepEqual(filterColumns(`((created_at > $2) AND (customer_id = $1))`, cols), ['customer_id', 'created_at']);
  assert.deepEqual(filterColumns(`((status)::text = 'paid'::text)`, cols), ['status']);
  assert.deepEqual(filterColumns(`(status <> 'x'::text)`, cols), []);
  assert.deepEqual(filterColumns(`((total > 5) AND (created_at < now()))`, cols), ['total']);
});

test('a query filtering a large table gets an index, with a gain measured and nothing left behind', async () => {
  const r = await call('POST', '/admin/v1/advisors/indexes', service, {
    query: `SELECT id, total FROM public.orders WHERE customer_id = 42 AND created_at > now() - interval '7 days'`,
  });
  assert.equal(r.statusCode, 200, r.body);
  const body = JSON.parse(r.body);
  assert.equal(body.analysed, 1);
  const sug = body.suggestions[0];
  assert.deepEqual(sug.columns, ['customer_id', 'created_at']);
  assert.equal(sug.measured, true);
  assert.ok(sug.gain_percent > 50, `gain ${sug.gain_percent}`);
  assert.ok(sug.queries[0].cost_after < sug.queries[0].cost_before);
  assert.match(
    sug.sql,
    /^CREATE INDEX CONCURRENTLY IF NOT EXISTS "orders_customer_id_created_at_idx" ON "public"\."orders"/,
  );
  assert.equal(sug.rows, 60000);
  // The trial index was rolled back.
  const left = await s.ctx.db.query(
    `SELECT 1 FROM pg_indexes WHERE tablename = 'orders' AND indexname LIKE '%customer%'`,
  );
  assert.equal(left.rowCount, 0);

  // Once the index exists, it is no longer suggested.
  await s.ctx.db.query(sug.migration);
  const again = JSON.parse(
    (await call('POST', '/admin/v1/advisors/indexes', service, { query: `SELECT * FROM orders WHERE customer_id = 7` }))
      .body,
  );
  assert.equal(again.suggestions.length, 0);
});

test('only SELECTs are analysed, with parameters planned generically; anon is refused', async () => {
  const w = JSON.parse(
    (await call('POST', '/admin/v1/advisors/indexes', service, { query: `DELETE FROM orders` })).body,
  );
  assert.equal(w.analysed, 0);
  assert.match(w.skipped[0].reason, /Only SELECT/);
  assert.equal((await s.ctx.db.query('SELECT count(*)::int AS n FROM orders')).rows[0].n, 60000);
  const p = JSON.parse(
    (await call('POST', '/admin/v1/advisors/indexes', service, { query: `SELECT * FROM orders WHERE status = $1` }))
      .body,
  );
  assert.equal(p.analysed, 1);
  assert.deepEqual(p.suggestions[0]?.columns ?? [], p.suggestions.length ? ['status'] : []);
  assert.equal((await call('GET', '/admin/v1/advisors/indexes', anon)).statusCode, 403);
  const g = JSON.parse((await call('GET', '/admin/v1/advisors/indexes', service)).body);
  assert.ok(['pg_stat_statements', 'none'].includes(g.source));
});
