import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { ESTIMATE_EXACT_BELOW } from '../../src/rest/routes.js';
import { freshServer, newIp } from './helpers.js';

// M6.14: a REST request sends BEGIN and its settings in one message, and Prefer: count= takes
// exact, planned and estimated.
let s: Server;
let anon: string;

before(async () => {
  s = await freshServer('bauta_test_rest_roundtrips');
  anon = await s.ctx.jwt.anonKey;
  await s.ctx.db.query(`
    CREATE TABLE public.events (id serial PRIMARY KEY, kind text NOT NULL);
    INSERT INTO public.events (kind) SELECT (ARRAY['a','b'])[1 + g % 2] FROM generate_series(1, 50000) g;
    ANALYZE public.events;
    GRANT SELECT ON public.events TO anon;
    CREATE FUNCTION public.request_settings() RETURNS jsonb LANGUAGE sql STABLE AS $$
      SELECT jsonb_build_object('role', current_user, 'timeout', current_setting('statement_timeout'),
        'claims_role', auth.jwt() ->> 'role', 'search_path', current_setting('search_path'))
    $$;
    GRANT EXECUTE ON FUNCTION public.request_settings() TO anon;`);
  await s.ctx.schema.load();
});

after(async () => {
  await s?.close();
});

const get = (url: string, headers: Record<string, string> = {}) =>
  s.app.inject({ url, headers: { apikey: anon, ...headers }, remoteAddress: newIp() });

test('a read is three round trips: BEGIN with every setting, the query, COMMIT', async () => {
  await get('/rest/v1/events?id=eq.1'); // warm the schema and key caches
  const sent: string[] = [];
  const orig = pg.Client.prototype.query;
  (pg.Client.prototype as any).query = function (q: unknown, ...rest: unknown[]) {
    sent.push(typeof q === 'string' ? q : String((q as { text?: string }).text));
    return (orig as (...x: unknown[]) => unknown).call(this, q, ...rest);
  };
  try {
    const r = await get('/rest/v1/events?select=id&id=lt.5');
    assert.equal(r.statusCode, 200);
    assert.equal(sent.length, 3, sent.join('\n'));
    assert.match(sent[0], /^BEGIN; SELECT set_config\('role', 'anon', true\), set_config\('request\.jwt\.claims'/);
    assert.match(sent[2], /^COMMIT$/);
  } finally {
    pg.Client.prototype.query = orig;
  }
  // And the settings took effect for the request's SQL.
  const rpc = await get('/rest/v1/rpc/request_settings');
  assert.equal(rpc.statusCode, 200, rpc.body);
  const v = rpc.json();
  assert.equal(v.role, 'anon');
  assert.equal(v.timeout, '15s');
  assert.equal(v.claims_role, 'anon');
  assert.match(v.search_path, /public/);
  // Nothing leaks to the next request on the same connection.
  const owner = await s.ctx.db.query(`SELECT current_user AS u, current_setting('request.jwt.claims', true) AS c`);
  assert.notEqual(owner.rows[0].u, 'anon');
  assert.ok(!owner.rows[0].c, 'claims were transaction-local');
});

test('Prefer: count=exact, planned and estimated', async () => {
  const range = (r: { headers: Record<string, unknown> }) => String(r.headers['content-range']);
  const exact = await get('/rest/v1/events?select=id&limit=1', { prefer: 'count=exact' });
  assert.equal(range(exact), '0-0/50000');
  assert.equal(exact.statusCode, 206);

  const planned = await get('/rest/v1/events?select=id&limit=1', { prefer: 'count=planned' });
  const estimate = Number(range(planned).split('/')[1]);
  assert.ok(Math.abs(estimate - 50000) <= 2500, `planned ${estimate}`);
  const filtered = Number(
    range(await get('/rest/v1/events?select=id&kind=eq.a&limit=1', { prefer: 'count=planned' })).split('/')[1],
  );
  assert.ok(Math.abs(filtered - 25000) <= 2500, `planned with a filter ${filtered}`);

  // estimated: exact under the threshold, the planner's figure above it.
  assert.ok(ESTIMATE_EXACT_BELOW < 50000);
  assert.equal(
    range(await get('/rest/v1/events?select=id&id=lt.100&limit=1', { prefer: 'count=estimated' })),
    '0-0/99',
  );
  const big = Number(
    range(await get('/rest/v1/events?select=id&limit=1', { prefer: 'count=estimated' })).split('/')[1],
  );
  assert.ok(Math.abs(big - 50000) <= 2500, `estimated ${big}`);

  // HEAD takes the same preference (exact when none is given); no count without a preference.
  const head = await s.app.inject({
    method: 'HEAD',
    url: '/rest/v1/events?id=lt.11',
    headers: { apikey: anon },
    remoteAddress: newIp(),
  });
  assert.equal(range(head), '*/10');
  assert.equal(range(await get('/rest/v1/events?select=id&limit=1')), '0-0/*');
  // A planned count never refuses a range as past the end: it is an estimate.
  assert.equal(
    (await get('/rest/v1/events?select=id&offset=49999&limit=1', { prefer: 'count=planned' })).statusCode !== 416,
    true,
  );
});

test('claims with quotes and backslashes reach SQL intact (quoted, not interpolated)', async () => {
  const hostile = `O'Brien\\'); DROP TABLE public.events; -- \\x00 $$ "quoted"`;
  const r = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    remoteAddress: newIp(),
    headers: { apikey: anon },
    payload: { email: 'quote@example.com', password: 'correct horse battery staple', data: { name: hostile } },
  });
  assert.equal(r.statusCode, 200, r.body);
  const token = r.json().access_token as string;
  await s.ctx.db.query(`CREATE FUNCTION public.my_name() RETURNS text LANGUAGE sql STABLE AS
    $f$ SELECT auth.jwt() -> 'user_metadata' ->> 'name' $f$; GRANT EXECUTE ON FUNCTION public.my_name() TO authenticated;`);
  await s.ctx.schema.load();
  const me = await s.app.inject({
    url: '/rest/v1/rpc/my_name',
    headers: { apikey: anon, authorization: `Bearer ${token}` },
    remoteAddress: newIp(),
  });
  assert.equal(me.statusCode, 200, me.body);
  assert.equal(me.json(), hostile);
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.events`)).rows[0].n, 50000);
});
