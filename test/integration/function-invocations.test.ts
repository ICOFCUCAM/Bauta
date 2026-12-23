import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

let s: Server;
let base: string;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_function_invocations', { FUNCTIONS_DIR: '/tmp/bauta-test-fn-invocations' });
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  service = await s.ctx.jwt.serviceKey;
  // 60 invocations of "orders" over the last three days, plus one of another function.
  await s.ctx.db.query(
    `INSERT INTO bauta.function_logs (function, version, at, method, path, status, duration_ms, logs, error, request_id, trigger)
     SELECT 'orders', 1 + (i % 2), now() - make_interval(hours => i),
            'POST', '/orders/' || i, CASE WHEN i % 10 = 0 THEN 500 WHEN i % 5 = 0 THEN 404 ELSE 200 END, 10 + i,
            jsonb_build_array(jsonb_build_object('level', 'log', 'msg', CASE WHEN i = 7 THEN 'charged card 4242' ELSE 'ok' END)),
            CASE WHEN i = 13 THEN 'TypeError: boom' END, 'req-' || i, CASE WHEN i % 3 = 0 THEN 'schedule' ELSE 'http' END
       FROM generate_series(0, 59) i;
     INSERT INTO bauta.function_logs (function, method, path, status) VALUES ('other', 'GET', '/x', 200);`,
  );
});

after(async () => {
  await s.close();
});

async function logs(query: Record<string, string> = {}) {
  const r = await fetch(`${base}/admin/v1/functions/orders/logs?${new URLSearchParams(query)}`, {
    headers: { apikey: service },
  });
  return { status: r.status, next: r.headers.get('x-next-before-id'), rows: (await r.json()) as any[] };
}

test('invocation history filters by time, status, trigger, version and text', async () => {
  const all = await logs({ limit: '500' });
  assert.equal(all.rows.length, 60);
  assert.equal(all.next, null);
  assert.ok(all.rows.every((r) => r.function === 'orders'));

  const day = await logs({ since: new Date(Date.now() - 24.5 * 3_600_000).toISOString(), limit: '500' });
  assert.equal(day.rows.length, 25); // hours 0..24
  const older = await logs({ until: new Date(Date.now() - 47.5 * 3_600_000).toISOString(), limit: '500' });
  assert.equal(older.rows.length, 12); // hours 48..59

  const s5 = await logs({ status: '5xx', limit: '500' });
  assert.equal(s5.rows.length, 6);
  assert.ok(s5.rows.every((r) => r.status === 500));
  assert.equal((await logs({ status: '404', limit: '500' })).rows.length, 6);
  // "error": a 5xx, or a thrown error even when a status was sent
  assert.equal((await logs({ status: 'error', limit: '500' })).rows.length, 7);

  assert.equal((await logs({ trigger: 'schedule', limit: '500' })).rows.length, 20);
  assert.equal((await logs({ version: '2', limit: '500' })).rows.length, 30);

  const card = await logs({ q: '4242' });
  assert.deepEqual(
    card.rows.map((r) => r.path),
    ['/orders/7'],
  );
  assert.equal((await logs({ q: 'typeerror' })).rows[0].request_id, 'req-13');
  assert.equal((await logs({ q: 'req-42' })).rows[0].path, '/orders/42');
  // LIKE wildcards in the search are literal
  assert.equal((await logs({ q: '%' })).rows.length, 0);

  const bads: Record<string, string>[] = [
    { status: 'nope' },
    { since: 'yesterday-ish' },
    { version: 'x' },
    { before_id: '1; drop' },
  ];
  for (const bad of bads) {
    assert.equal((await logs(bad)).status, 400, JSON.stringify(bad));
  }
});

test('invocation history pages with before_id', async () => {
  const seen: number[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const page = await logs({ limit: '25', status: '2xx', ...(cursor ? { before_id: cursor } : {}) });
    seen.push(...page.rows.map((r) => Number(r.id)));
    cursor = page.next;
    pages++;
  } while (cursor && pages < 10);
  assert.equal(pages, 2); // 48 successful rows: 25 + 23
  assert.equal(seen.length, 48);
  assert.equal(new Set(seen).size, 48);
  assert.deepEqual(
    seen,
    [...seen].sort((a, b) => b - a),
  );
});

test('each invocation records the server that ran it; stats and history filter by server', async () => {
  const d = await fetch(`${base}/admin/v1/functions/where`, {
    method: 'PUT',
    headers: { apikey: service, 'content-type': 'application/json' },
    body: JSON.stringify({ source: `export default { fetch: () => new Response('here') }`, verify_jwt: false }),
  });
  assert.ok(d.status < 300, await d.text());
  assert.equal(await (await fetch(`${base}/functions/v1/where`)).text(), 'here');
  const [me] = (await s.ctx.db.query(`SELECT id FROM sentinel.nodes ORDER BY last_seen DESC LIMIT 1`)).rows;
  let rows: any[] = [];
  for (let i = 0; i < 50 && !rows.length; i++) {
    rows = await (await fetch(`${base}/admin/v1/functions/where/logs`, { headers: { apikey: service } })).json();
    if (!rows.length) await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(rows[0].node, me.id);

  // Two more servers ran "where": the stats name both, and a server filter narrows stats and history.
  await s.ctx.db.query(
    `INSERT INTO bauta.function_logs (function, version, at, method, path, status, duration_ms, node)
     SELECT 'where', 1, now() - make_interval(mins => i), 'GET', '/n/' || i, CASE WHEN i = 0 THEN 500 ELSE 200 END, 5,
            CASE WHEN i % 4 = 0 THEN 'node-b' ELSE 'node-a' END
       FROM generate_series(0, 7) i`,
  );
  const stats = async (q: string) =>
    (await fetch(`${base}/admin/v1/functions/where/stats?range=1h${q}`, { headers: { apikey: service } })).json();
  const all = await stats('');
  assert.deepEqual(all.nodes, [
    { node: 'node-a', invocations: 6, errors: 0 },
    { node: 'node-b', invocations: 2, errors: 1 },
    { node: me.id, invocations: 1, errors: 0 },
  ]);
  assert.equal(all.totals.invocations, 9);
  const b = await stats('&node=node-b');
  assert.equal(b.node, 'node-b');
  assert.equal(b.totals.invocations, 2);
  assert.equal(b.totals.errors, 1);
  assert.equal(
    b.series.reduce((n: number, x: { invocations: number }) => n + x.invocations, 0),
    2,
  );
  const hist = {
    rows: (await (
      await fetch(`${base}/admin/v1/functions/where/logs?node=node-a&limit=500`, { headers: { apikey: service } })
    ).json()) as any[],
  };
  assert.equal(hist.rows.length, 6);
  assert.ok(hist.rows.every((r) => r.node === 'node-a'));
  // SQL over logs sees the server too.
  const sql = await fetch(`${base}/admin/v1/logs/sql`, {
    method: 'POST',
    headers: { apikey: service, 'content-type': 'application/json' },
    body: JSON.stringify({
      sql: `select node, count(*)::int as n from function_logs where node like 'node-%' group by 1 order by 1`,
    }),
  });
  assert.deepEqual((await sql.json()).rows, [
    { node: 'node-a', n: 6 },
    { node: 'node-b', n: 2 },
  ]);
});
