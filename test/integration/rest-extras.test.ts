import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';
import { parseRange, toCsv } from '../../src/rest/routes.js';

/** REST: exposed schemas (Accept-Profile / Content-Profile), aggregates, CSV and Range. */
const DB = 'stopalava_test_rest_extras';
let s: Server;
let anon: string;
let service: string;

before(async () => {
  s = await freshServer(DB, { API_SCHEMAS: 'public,inventory' });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.sales (id int PRIMARY KEY, region text, amount numeric, note text);
    INSERT INTO public.sales VALUES (1, 'north', 10, 'a'), (2, 'north', 30, 'b, "quoted"'), (3, 'south', 5, NULL),
      (4, 'south', 15, 'line
break'), (5, 'east', 100, 'e');
    GRANT SELECT ON public.sales TO anon;
    CREATE SCHEMA inventory;
    GRANT USAGE ON SCHEMA inventory TO anon, authenticated, service_role;
    CREATE TABLE inventory.items (id int PRIMARY KEY, name text, qty int);
    CREATE TABLE public.items (id int PRIMARY KEY, label text);
    INSERT INTO inventory.items VALUES (1, 'bolt', 7);
    INSERT INTO public.items VALUES (1, 'public item');
    GRANT SELECT, INSERT ON inventory.items TO anon;
    GRANT SELECT ON public.items TO anon;
    CREATE FUNCTION inventory.total_qty() RETURNS int LANGUAGE sql STABLE AS $$ SELECT sum(qty)::int FROM inventory.items $$;
    GRANT EXECUTE ON FUNCTION inventory.total_qty() TO anon;
  `);
  await s.ctx.schema.load();
});

after(async () => {
  await s.close();
});

const get = (url: string, headers: Record<string, string> = {}) =>
  s.app.inject({ method: 'GET', url, headers: { apikey: anon, ...headers }, remoteAddress: newIp() });

test('Accept-Profile and Content-Profile pick an exposed schema', async () => {
  const def = await get('/rest/v1/items');
  assert.deepEqual(def.json(), [{ id: 1, label: 'public item' }]);
  assert.equal(def.headers['content-profile'], undefined);

  const inv = await get('/rest/v1/items', { 'accept-profile': 'inventory' });
  assert.equal(inv.statusCode, 200, inv.body);
  assert.deepEqual(inv.json(), [{ id: 1, name: 'bolt', qty: 7 }]);
  assert.equal(inv.headers['content-profile'], 'inventory');

  const ins = await s.app.inject({
    method: 'POST',
    url: '/rest/v1/items',
    headers: { apikey: anon, 'content-profile': 'inventory', prefer: 'return=representation' },
    payload: { id: 2, name: 'nut', qty: 3 },
    remoteAddress: newIp(),
  });
  assert.equal(ins.statusCode, 201, ins.body);
  assert.equal(ins.json()[0].name, 'nut');

  const rpc = await s.app.inject({
    method: 'POST',
    url: '/rest/v1/rpc/total_qty',
    headers: { apikey: anon, 'content-profile': 'inventory' },
    payload: {},
    remoteAddress: newIp(),
  });
  assert.equal(rpc.json(), 10);

  const bad = await get('/rest/v1/items', { 'accept-profile': 'auth' });
  assert.equal(bad.statusCode, 406);
  assert.match(bad.json().message, /public, inventory/);
});

test('API_SCHEMAS refuses platform schemas', async () => {
  const { loadConfig } = await import('../../src/config.js');
  const old = process.env.API_SCHEMAS;
  process.env.API_SCHEMAS = 'public,auth';
  try {
    assert.throws(() => loadConfig(), /"auth" is managed by Stopalava/);
  } finally {
    process.env.API_SCHEMAS = old;
  }
});

test('aggregates: count(), sum, avg, min, max, grouped by the other columns', async () => {
  const total = await get('/rest/v1/sales?select=count()');
  assert.deepEqual(total.json(), [{ count: 5 }]);
  const by = await get('/rest/v1/sales?select=region,total:amount.sum(),n:count()&order=region');
  assert.deepEqual(
    by.json().map((r: Record<string, unknown>) => [r.region, Number(r.total), r.n]),
    [
      ['east', 100, 1],
      ['north', 40, 2],
      ['south', 20, 2],
    ],
  );
  const stats = (await get('/rest/v1/sales?select=amount.avg()::int,amount.min(),amount.max()&region=eq.north')).json();
  assert.equal(stats[0].avg, 20);
  assert.equal(Number(stats[0].min), 10);
  assert.equal(Number(stats[0].max), 30);
  // Counted groups with Prefer: count=exact.
  const counted = await get('/rest/v1/sales?select=region,count()', { prefer: 'count=exact' });
  assert.match(String(counted.headers['content-range']), /\/3$/);

  assert.equal((await get('/rest/v1/sales?select=*,count()')).statusCode, 400);
  assert.equal((await get('/rest/v1/sales?select=nope.sum()')).statusCode, 400);
  assert.equal((await get('/rest/v1/sales?select=amount.median()')).statusCode, 400);
});

test('CSV output', async () => {
  const r = await get('/rest/v1/sales?select=id,region,note&order=id', { accept: 'text/csv' });
  assert.equal(r.statusCode, 200);
  assert.match(String(r.headers['content-type']), /^text\/csv/);
  const lines = r.body.split('\r\n');
  assert.equal(lines[0], 'id,region,note');
  assert.equal(lines[1], '1,north,a');
  assert.equal(lines[2], '2,north,"b, ""quoted"""');
  assert.equal(lines[3], '3,south,');
  assert.match(r.body, /4,south,"line\nbreak"/);
  // An empty result still has its header.
  const none = await get('/rest/v1/sales?select=id,region&id=eq.999', { accept: 'text/csv' });
  assert.equal(none.body, 'id,region\r\n');
  assert.equal(toCsv([{ a: { x: 1 }, b: null }]), 'a,b\r\n"{""x"":1}",\r\n');
});

test('Range request headers page like PostgREST', async () => {
  assert.deepEqual(parseRange('0-24'), { offset: 0, limit: 25 });
  assert.deepEqual(parseRange('10-'), { offset: 10 });
  assert.throws(() => parseRange('5-1'), /before its start/);
  const r = await get('/rest/v1/sales?select=id&order=id', {
    range: '1-2',
    'range-unit': 'items',
    prefer: 'count=exact',
  });
  assert.equal(r.statusCode, 206);
  assert.deepEqual(r.json(), [{ id: 2 }, { id: 3 }]);
  assert.equal(r.headers['content-range'], '1-2/5');
  const all = await get('/rest/v1/sales?select=id', { range: '0-9', prefer: 'count=exact' });
  assert.equal(all.statusCode, 200);
  assert.equal(all.headers['content-range'], '0-4/5');
  const past = await get('/rest/v1/sales?select=id', { range: '10-20', prefer: 'count=exact' });
  assert.equal(past.statusCode, 416);
  assert.equal(past.headers['content-range'], '*/5');
  assert.equal((await get('/rest/v1/sales', { range: 'bytes' })).statusCode, 416);
  void service;
});
