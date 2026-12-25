import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

// A streaming standby of the test cluster (e.g. made with pg_basebackup -R and started on 5434).
const REPLICA_URL = process.env.TEST_REPLICA_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
const DB = 'bauta_test_replicas';
let s: Server;
let service: string;
let anon: string;
let standby: pg.Client;

const replica = REPLICA_URL ? new URL(REPLICA_URL) : undefined;
const conn = () => ({
  host: replica!.hostname,
  port: Number(replica!.port || 5432),
  dbname: DB,
  user: decodeURIComponent(replica!.username) || 'postgres',
  ...(replica!.password && { password: decodeURIComponent(replica!.password) }),
  sslmode: 'disable',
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
const rest = async (path: string, headers: Record<string, string> = {}) => {
  const r = await s.app.inject({ method: 'GET', url: path, headers: { apikey: anon, ...headers } });
  return { status: r.statusCode, servedBy: r.headers['x-bauta-served-by'], json: JSON.parse(r.body) };
};
async function until<T>(what: string, fn: () => Promise<T | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
/** Wait until the standby has replayed everything the primary has written so far. */
async function caughtUp() {
  const lsn = (await s.ctx.db.query(`SELECT pg_current_wal_lsn()::text AS l`)).rows[0].l;
  await until('the standby to catch up', async () => {
    const r = await standby.query(`SELECT pg_last_wal_replay_lsn() >= $1::pg_lsn AS ok`, [lsn]);
    return r.rows[0].ok;
  });
}

before(async () => {
  if (!replica) return;
  s = await freshServer(DB);
  service = await s.ctx.jwt.serviceKey;
  anon = await s.ctx.jwt.anonKey;
  await s.ctx.db.query(`
    CREATE TABLE public.items (id int PRIMARY KEY, name text);
    INSERT INTO public.items VALUES (1, 'kettle'), (2, 'teapot');
    GRANT SELECT ON public.items TO anon;
    CREATE VIEW public.where_am_i AS SELECT pg_is_in_recovery() AS standby;
    GRANT SELECT ON public.where_am_i TO anon;
    CREATE TABLE public.hits (at timestamptz DEFAULT now());
    CREATE FUNCTION public.count_hit() RETURNS int LANGUAGE sql VOLATILE SECURITY DEFINER
      AS 'INSERT INTO public.hits DEFAULT VALUES; SELECT count(*)::int FROM public.hits';
    CREATE VIEW public.counted AS SELECT public.count_hit() AS hits;
    GRANT SELECT ON public.counted TO anon;
    CREATE FUNCTION public.on_standby() RETURNS boolean LANGUAGE sql STABLE AS 'SELECT pg_is_in_recovery()';
    GRANT EXECUTE ON FUNCTION public.on_standby() TO anon;
    GRANT EXECUTE ON FUNCTION public.count_hit() TO anon;
    GRANT INSERT ON public.items TO anon;`);
  await call('POST', '/rest/v1/_reload');
  const u = new URL(REPLICA_URL!);
  u.pathname = `/${DB}`;
  standby = new pg.Client({ connectionString: u.toString() });
  await until('the new database on the standby', async () => {
    await standby.connect();
    return true;
  });
  await caughtUp();
});

after(async () => {
  if (!replica) return;
  await standby?.query(`SELECT pg_wal_replay_resume()`).catch(() => {});
  await standby?.end().catch(() => {});
  await s?.close();
});

test('registering a replica checks that it is a standby of this database', async (t) => {
  if (!replica) return t.skip('TEST_REPLICA_DATABASE_URL is not set');
  // The primary itself accepts writes: refused.
  const primary = new URL(ADMIN_URL);
  let r = await call('POST', '/admin/v1/replicas', {
    ...conn(),
    name: 'self',
    host: primary.hostname,
    port: Number(primary.port || 5432),
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'not_a_replica');
  // Nothing listening: refused with the reason.
  r = await call('POST', '/admin/v1/replicas', { ...conn(), name: 'nowhere', port: 1 });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'replica_unreachable');
  r = await call('POST', '/admin/v1/replicas', { ...conn(), name: 'bad name' });
  assert.equal(r.status, 400);

  r = await call('POST', '/admin/v1/replicas', { ...conn(), name: 'eu-1', region: 'eu-west', max_lag_seconds: 5 });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.status, 'healthy');
  assert.equal(r.json.routing, true);
  assert.equal(r.json.region, 'eu-west');
  assert.ok(r.json.lag_seconds !== null && r.json.lag_seconds <= 5);
  assert.equal('secret' in r.json, false);
  assert.equal((await call('POST', '/admin/v1/replicas', { ...conn(), name: 'eu-1' })).status, 409);
  const list = await call('GET', '/admin/v1/replicas');
  assert.deepEqual(
    list.json.map((x: { name: string }) => x.name),
    ['eu-1'],
  );
});

test('REST reads go to a healthy replica, and to the primary when asked or when the replica cannot answer', async (t) => {
  if (!replica) return t.skip('TEST_REPLICA_DATABASE_URL is not set');
  let r = await rest('/rest/v1/where_am_i');
  assert.equal(r.status, 200);
  assert.equal(r.servedBy, 'replica:eu-1');
  assert.deepEqual(r.json, [{ standby: true }]);
  r = await rest('/rest/v1/items?order=id');
  assert.equal(r.servedBy, 'replica:eu-1');
  assert.deepEqual(
    r.json.map((x: { name: string }) => x.name),
    ['kettle', 'teapot'],
  );
  // Read-your-writes: the client asks for the primary.
  r = await rest('/rest/v1/where_am_i', { 'x-bauta-read-from': 'primary' });
  assert.equal(r.servedBy, 'primary');
  assert.deepEqual(r.json, [{ standby: false }]);
  // A view that writes can't run on a standby: the same request is answered by the primary.
  r = await rest('/rest/v1/counted');
  assert.equal(r.status, 200);
  assert.equal(r.servedBy, 'primary');
  assert.equal(r.json[0].hits, 1);
  // Writes never go to a replica.
  const w = await s.app.inject({
    method: 'POST',
    url: '/rest/v1/items',
    headers: { apikey: service, 'content-type': 'application/json' },
    payload: JSON.stringify({ id: 3, name: 'mug' }),
  });
  assert.equal(w.statusCode, 201);
  assert.equal(w.headers['x-bauta-served-by'], undefined);
  const stats = (await call('GET', '/admin/v1/replicas/eu-1')).json;
  assert.ok(stats.reads_served >= 2);
  assert.ok(stats.fallbacks >= 1);
});

test('RPC GET calls and GraphQL queries are read from the replica; writes stay on the primary (M6.5)', async (t) => {
  if (!replica) return t.skip('TEST_REPLICA_DATABASE_URL is not set');
  await caughtUp();
  // A read-only function called with GET: the standby answers.
  let r = await rest('/rest/v1/rpc/on_standby');
  assert.equal(r.status, 200);
  assert.equal(r.servedBy, 'replica:eu-1');
  assert.equal(r.json, true);
  r = await rest('/rest/v1/rpc/on_standby', { 'x-bauta-read-from': 'primary' });
  assert.equal(r.servedBy, 'primary');
  assert.equal(r.json, false);
  // A function that writes, called with GET: the standby can't, the primary is asked and refuses
  // it too (a GET is read only), so the answer is the same as without replicas.
  r = await rest('/rest/v1/rpc/count_hit');
  assert.equal(r.servedBy, 'primary');
  assert.notEqual(r.status, 200);
  assert.match(JSON.stringify(r.json), /read-only transaction/);
  // POST may write, so it never goes to a replica.
  const post = await s.app.inject({
    method: 'POST',
    url: '/rest/v1/rpc/count_hit',
    headers: { apikey: anon },
    payload: {},
  });
  assert.equal(post.statusCode, 200, post.body);
  assert.equal(post.headers['x-bauta-served-by'], undefined);

  const gql = async (query: string) => {
    const g = await s.app.inject({ method: 'POST', url: '/graphql/v1', headers: { apikey: anon }, payload: { query } });
    return { servedBy: g.headers['x-bauta-served-by'], json: g.json() };
  };
  const q = await gql(`{ itemsCollection(orderBy: [{ id: AscNullsLast }]) { edges { node { name } } } }`);
  assert.equal(q.json.errors, undefined, JSON.stringify(q.json.errors));
  assert.equal(q.servedBy, 'replica:eu-1');
  assert.deepEqual(
    q.json.data.itemsCollection.edges.map((e: { node: { name: string } }) => e.node.name),
    ['kettle', 'teapot', 'mug'],
  );
  // A caller's mistake is answered as an error, and doesn't take the replica out of service.
  const bad = await gql(`{ itemsCollection(first: 5000) { edges { node { name } } } }`);
  assert.match(bad.json.errors[0].message, /first must be/);
  const m = await gql(`mutation { insertIntoitemsCollection(objects: [{ id: 4, name: "cup" }]) { affectedCount } }`);
  assert.equal(m.json.errors, undefined, JSON.stringify(m.json.errors));
  assert.equal(m.json.data.insertIntoitemsCollection.affectedCount, 1);
  assert.equal(m.servedBy, undefined, 'mutations run on the primary');
  assert.equal((await gql(`{ itemsCollection { totalCount } }`)).servedBy, 'replica:eu-1');
});

test('a replica that falls behind its limit stops serving reads until it catches up', async (t) => {
  if (!replica) return t.skip('TEST_REPLICA_DATABASE_URL is not set');
  assert.equal((await call('PATCH', '/admin/v1/replicas/eu-1', { max_lag_seconds: 1 })).status, 200);
  await standby.query(`SELECT pg_wal_replay_pause()`);
  try {
    await s.ctx.db.query(`INSERT INTO public.items VALUES (10, 'late')`);
    await new Promise((r) => setTimeout(r, 1500));
    await s.ctx.db.query(`INSERT INTO public.items VALUES (11, 'later')`);
    const r = await call('POST', '/admin/v1/replicas/eu-1/check');
    assert.equal(r.json.status, 'lagging', JSON.stringify(r.json));
    assert.ok(r.json.lag_bytes > 0);
    assert.equal(r.json.routing, false);
    const read = await rest('/rest/v1/items?id=eq.11');
    assert.equal(read.servedBy, 'primary');
    assert.equal(read.json.length, 1);
  } finally {
    await standby.query(`SELECT pg_wal_replay_resume()`);
  }
  await caughtUp();
  const r = await call('POST', '/admin/v1/replicas/eu-1/check');
  assert.equal(r.json.status, 'healthy', JSON.stringify(r.json));
  assert.equal((await rest('/rest/v1/items?id=eq.11')).servedBy, 'replica:eu-1');

  // Falling behind and catching up are in the logs explorer (service "replicas").
  await s.ctx.telemetry!.flush();
  const events = (
    await s.ctx.db.query(
      `SELECT level, message, data FROM bauta.logs WHERE service = 'replicas' AND event = 'replica.status' ORDER BY id`,
    )
  ).rows;
  const lagging = events.findIndex((e) => e.data.status === 'lagging');
  assert.ok(lagging >= 0, JSON.stringify(events));
  assert.equal(events[lagging].level, 'warn');
  assert.equal(events[lagging].data.replica, 'eu-1');
  assert.match(events[lagging].message, /Behind the primary/);
  assert.ok(events.slice(lagging + 1).some((e) => e.data.status === 'healthy' && e.data.from === 'lagging'));

  // Taking it out of rotation, then removing it.
  assert.equal((await call('PATCH', '/admin/v1/replicas/eu-1', { serve_reads: false })).json.routing, false);
  assert.equal((await rest('/rest/v1/items')).servedBy, 'primary');
  assert.equal((await call('DELETE', '/admin/v1/replicas/eu-1')).status, 204);
  assert.equal((await rest('/rest/v1/items')).servedBy, undefined);
  assert.equal((await call('GET', '/admin/v1/replicas/eu-1')).status, 404);
});
