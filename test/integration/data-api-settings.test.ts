import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

/**
 * Data API settings (Project settings → Data API): the row cap, extra schemas on the search path
 * and the on/off switch, all applied without a restart.
 */
let s: Server;
let anon: string;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_data_api_settings');
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.numbers (n int PRIMARY KEY);
    INSERT INTO public.numbers SELECT generate_series(1, 25);
    GRANT SELECT ON public.numbers TO anon;
    CREATE SCHEMA helpers;
    GRANT USAGE ON SCHEMA helpers TO anon;
    CREATE FUNCTION helpers.double_it(x int) RETURNS int LANGUAGE sql AS 'SELECT x * 2';
    CREATE FUNCTION public.twice(x int) RETURNS int LANGUAGE plpgsql AS 'BEGIN RETURN double_it(x); END';
    GRANT EXECUTE ON FUNCTION public.twice(int) TO anon;
  `);
  await s.app.inject({ method: 'POST', url: '/rest/v1/_reload', headers: { apikey: service } });
});

after(async () => {
  await s.close();
});

const set = async (values: Record<string, unknown>) => {
  const r = await s.app.inject({
    method: 'PATCH',
    url: '/admin/v1/settings',
    remoteAddress: '127.0.0.1',
    headers: { apikey: service },
    payload: { values },
  });
  assert.equal(r.statusCode, 200, r.body);
};
const get = (url: string, key = anon) => s.app.inject({ method: 'GET', url, headers: { apikey: key } });
const rpc = () =>
  s.app.inject({ method: 'POST', url: '/rest/v1/rpc/twice', headers: { apikey: anon }, payload: { x: 21 } });

test('max rows caps every read, with or without limit=', async () => {
  assert.equal((await get('/rest/v1/numbers?order=n')).json().length, 25);
  await set({ API_MAX_ROWS: 10 });
  try {
    assert.equal((await get('/rest/v1/numbers?order=n')).json().length, 10);
    assert.equal((await get('/rest/v1/numbers?order=n&limit=20')).json().length, 10);
    assert.equal((await get('/rest/v1/numbers?order=n&limit=3')).json().length, 3);
  } finally {
    await set({ API_MAX_ROWS: null });
  }
  assert.equal((await get('/rest/v1/numbers?order=n')).json().length, 25);
});

test('extra search path: unqualified names in functions resolve in the listed schemas', async () => {
  const before = await rpc();
  assert.notEqual(before.statusCode, 200, 'double_it is not on the default search path');
  await set({ API_EXTRA_SEARCH_PATH: ['helpers'] });
  try {
    const r = await rpc();
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json(), 42);
  } finally {
    await set({ API_EXTRA_SEARCH_PATH: null });
  }
});

test('turning the Data API off refuses API keys and users but not the service role', async () => {
  await set({ API_ENABLED: false });
  try {
    const off = await get('/rest/v1/numbers');
    assert.equal(off.statusCode, 503);
    assert.equal(off.json().code, 'data_api_disabled');
    assert.equal((await rpc()).statusCode, 503);
    const svc = await get('/rest/v1/numbers?limit=1', service);
    assert.equal(svc.statusCode, 200, svc.body);
  } finally {
    await set({ API_ENABLED: null });
  }
  assert.equal((await get('/rest/v1/numbers?limit=1')).statusCode, 200);
});

test('a bad extra search path is refused', async () => {
  const r = await s.app.inject({
    method: 'PATCH',
    url: '/admin/v1/settings',
    remoteAddress: '127.0.0.1',
    headers: { apikey: service },
    payload: { values: { API_EXTRA_SEARCH_PATH: ['Bad-Name'] } },
  });
  assert.equal(r.statusCode, 422, r.body);
  assert.equal(r.json().code, 'invalid_settings');
});
