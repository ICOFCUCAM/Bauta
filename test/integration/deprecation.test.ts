import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { parseDeprecation } from '../../src/rest/schema.js';
import { freshServer, newIp } from './helpers.js';

// D-12: a table, view or function marked `@deprecated <date>` in its comment says so on every
// answer (Deprecation, Sunset and Link headers) and in the generated OpenAPI.
let s: Server;
let anon: string;

before(async () => {
  s = await freshServer('bauta_test_deprecation');
  anon = await s.ctx.jwt.anonKey;
  await s.ctx.db.query(`
    CREATE TABLE public.old_things (id int PRIMARY KEY);
    CREATE TABLE public.things (id int PRIMARY KEY);
    GRANT SELECT ON public.old_things, public.things TO anon;
    COMMENT ON TABLE public.old_things IS 'Use things instead.
@deprecated 2026-12-01 sunset=2027-06-30 link=https://docs.example.com/migrate-things';
    CREATE FUNCTION public.old_hello() RETURNS text LANGUAGE sql AS $$ SELECT 'hi' $$;
    COMMENT ON FUNCTION public.old_hello() IS '@deprecated 2026-11-15';
    GRANT EXECUTE ON FUNCTION public.old_hello() TO anon;`);
  await s.ctx.schema.load();
});

after(async () => {
  await s?.close();
});

const call = (method: 'GET' | 'POST', url: string, headers: Record<string, string> = {}) =>
  s.app.inject({ method, url, headers: { apikey: anon, ...headers }, remoteAddress: newIp() });

test('the marker: date, optional sunset and https link; anything else is not a marker', () => {
  const d = parseDeprecation('text\n@deprecated 2026-12-01 sunset=2027-06-30 link=https://x.example/y');
  assert.equal(d?.since.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(d?.sunset?.toISOString(), '2027-06-30T00:00:00.000Z');
  assert.equal(d?.link, 'https://x.example/y');
  assert.deepEqual(Object.keys(parseDeprecation('@deprecated 2026-12-01 link=http://plain.example')!), ['since']);
  assert.equal(parseDeprecation('deprecated soon'), undefined);
  assert.equal(parseDeprecation('@deprecated 2026-13-45'), undefined);
  assert.equal(parseDeprecation(null), undefined);
});

test('deprecated tables and functions send Deprecation, Sunset and Link; others send none', async () => {
  const old = await call('GET', '/rest/v1/old_things', { origin: 'http://localhost:3000' });
  assert.equal(old.statusCode, 200, old.body);
  assert.equal(old.headers.deprecation, `@${Date.UTC(2026, 11, 1) / 1000}`);
  assert.equal(old.headers.sunset, 'Wed, 30 Jun 2027 00:00:00 GMT');
  assert.equal(old.headers.link, '<https://docs.example.com/migrate-things>; rel="deprecation"; type="text/html"');
  // Browsers may read them.
  assert.match(String(old.headers['access-control-expose-headers']), /Deprecation, Sunset, Link/);

  const fn = await call('POST', '/rest/v1/rpc/old_hello');
  assert.equal(fn.statusCode, 200, fn.body);
  assert.equal(fn.headers.deprecation, `@${Date.UTC(2026, 10, 15) / 1000}`);
  assert.equal(fn.headers.sunset, undefined);

  const now = await call('GET', '/rest/v1/things');
  assert.equal(now.statusCode, 200);
  assert.equal(now.headers.deprecation, undefined);
});

test('the OpenAPI marks the deprecated operations', async () => {
  const r = await s.app.inject({
    url: '/rest/v1/',
    headers: {
      apikey: await s.ctx.jwt.serviceKey,
      authorization: `Bearer ${await s.ctx.jwt.serviceKey}`,
      accept: 'application/openapi+json',
    },
    remoteAddress: newIp(),
  });
  assert.equal(r.statusCode, 200, r.body);
  const paths = r.json().paths;
  assert.equal(paths['/old_things'].get.deprecated, true);
  assert.match(paths['/old_things'].get.description, /Deprecated since 2026-12-01; removed after 2027-06-30/);
  assert.equal(paths['/rpc/old_hello'].post.deprecated, true);
  assert.equal(paths['/things'].get.deprecated, undefined);
});
