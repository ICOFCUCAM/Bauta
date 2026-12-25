// Round trips and latency of a REST read (M6.14 before/after). Not part of the test suite.
// Run: npx tsx test/bench/rest-roundtrips.mts (needs the test PostgreSQL); prints queries per request and mean latency.
import pg from 'pg';
import { freshServer, newIp } from '../integration/helpers.js';

const s = await freshServer('bauta_bench_rest');
await s.ctx.db.query(`CREATE TABLE public.items (id serial PRIMARY KEY, name text NOT NULL);
  INSERT INTO public.items (name) SELECT 'item ' || g FROM generate_series(1, 100) g;
  GRANT SELECT ON public.items TO anon; NOTIFY pgrst;`);
await s.ctx.schema?.load?.();
const anon = await s.ctx.jwt.anonKey;
let queries = 0;
const orig = pg.Client.prototype.query;
(pg.Client.prototype as any).query = function (...a: unknown[]) {
  queries++;
  return (orig as (...x: unknown[]) => unknown).apply(this, a);
};
const get = () =>
  s.app.inject({ url: '/rest/v1/items?select=id,name&id=lt.20', headers: { apikey: anon }, remoteAddress: newIp() });
for (let i = 0; i < 200; i++) await get(); // warm up
queries = 0;
const first = await get();
if (first.statusCode !== 200) throw new Error(first.body);
const perRequest = queries;
const N = 2000;
const t = performance.now();
for (let i = 0; i < N; i++) await get();
const ms = (performance.now() - t) / N;
console.error(JSON.stringify({ queries_per_request: perRequest, mean_ms: Math.round(ms * 1000) / 1000 }));
await s.close();
process.exit(0);
