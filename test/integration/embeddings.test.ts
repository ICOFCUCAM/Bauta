import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/**
 * M6.16: embedding jobs through the queue, and hybrid search with Reciprocal Rank Fusion.
 *
 * These tests run on every CI run without a model: a small stand-in server answers the same
 * `/v1/embeddings` route. Its vectors are bags of hashed words with a few Norwegian–English word
 * pairs mapped together, which is enough to check the plumbing (prefixes, queue, retries, leases,
 * re-embedding, deletes, RRF, RLS). The real-model test at the end runs only when
 * EMBEDDINGS_TEST_URL points at a Text Embeddings Inference server with multilingual-e5-small.
 */
const DB = 'bauta_test_embeddings';
const DIM = 512;
const PAIRS: Record<string, string> = {
  bil: 'car',
  hund: 'dog',
  katt: 'cat',
  hus: 'house',
  fjell: 'mountain',
  snø: 'snow',
};
let s: Server;
let service: string;
let fake: http.Server;
let fakeUrl = '';
let failNext = 0;
/** Runs while a request is being answered, to change a row mid-work. */
let duringRequest: (() => Promise<void>) | null = null;
const seen: string[] = [];

function vector(text: string): number[] {
  const v = new Array(DIM).fill(0);
  for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!raw || raw === 'query' || raw === 'passage') continue;
    const w = PAIRS[raw] ?? raw;
    v[createHash('sha256').update(w).digest()[0] % DIM] += 1;
  }
  return v;
}

const headers = () => ({ apikey: service, authorization: `Bearer ${service}` });
const call = (method: string, url: string, payload?: object, h: Record<string, string> = headers()) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: h, remoteAddress: newIp() });
const sql = (text: string, params: unknown[] = []) => s.ctx.db.query(text, params);
const workerOf = () => s.ctx.embeddings!;
async function drain() {
  for (let i = 0; i < 20; i++) if (!(await workerOf().tick())) break;
}

before(async () => {
  fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url !== '/v1/embeddings') return res.writeHead(404).end();
      if (failNext > 0) {
        failNext--;
        return res.writeHead(503).end('loading');
      }
      const { input } = JSON.parse(body) as { input: string[] };
      const hook = duringRequest;
      duringRequest = null;
      if (hook) {
        void hook().then(() => respond(input));
        return;
      }
      respond(input);
    });
    const respond = (input: string[]) => {
      seen.push(...input);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: input.map((t, index) => ({ index, embedding: vector(t) })) }));
    };
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  s = await freshServer(DB, {
    EMBEDDINGS_URL: fakeUrl,
    EMBEDDINGS_DIMENSIONS: String(DIM),
    EMBEDDINGS_INTERVAL_MS: '600000',
    // The stand-in model's similarities are lower than a real model's: one shared word in six.
    EMBEDDINGS_MIN_SIMILARITY: '0.25',
  });
  await s.app.ready();
  service = await s.ctx.jwt.serviceKey;
  await sql(`CREATE TABLE public.notes (id bigint PRIMARY KEY, body text, owner text)`);
  await sql(`INSERT INTO public.notes VALUES
    (1, 'Min bil er rød og rask', 'a'),
    (2, 'The dog sleeps in the house', 'a'),
    (3, 'Snø på fjellet i januar', 'b'),
    (4, 'A quick guide to PostgreSQL indexes', 'b'),
    (5, NULL, 'a')`);
});

after(async () => {
  delete process.env.EMBEDDINGS_URL;
  delete process.env.EMBEDDINGS_DIMENSIONS;
  delete process.env.EMBEDDINGS_INTERVAL_MS;
  delete process.env.EMBEDDINGS_MIN_SIMILARITY;
  await s?.close();
  await new Promise((r) => fake.close(r));
});

let jobId = '';

test('creating an index queues existing rows; the worker embeds them with e5 passage prefixes', async () => {
  const r = await call('POST', '/admin/v1/embeddings', {
    name: 'notes',
    table: 'notes',
    column: 'body',
    text_search_config: 'simple',
  });
  assert.equal(r.statusCode, 201, r.body);
  jobId = r.json().id;
  assert.equal(r.json().queued, 5);
  await drain();
  const list = (await call('GET', '/admin/v1/embeddings')).json();
  const idx = list.indexes.find((i: { name: string }) => i.name === 'notes');
  assert.equal(idx.embedded, 4, 'the row with no text gets no vector');
  assert.equal(idx.queued, 0);
  assert.equal(list.service.model, 'intfloat/multilingual-e5-small');
  assert.equal(idx.min_similarity, 0.25, 'a new index starts with the server default');
  assert.deepEqual(idx.key_columns, ['id']);
  assert.ok(seen.length >= 4 && seen.every((t) => t.startsWith('passage: ')), 'documents carry the passage prefix');
});

test('bad requests are refused: no primary key, a non-text column, BautaBase tables, a duplicate, a bad threshold', async () => {
  assert.equal(
    (await call('POST', '/admin/v1/embeddings', { name: 'x0', table: 'notes', column: 'body', min_similarity: 1.5 }))
      .statusCode,
    400,
  );
  await sql(`CREATE TABLE public.nopk (body text)`);
  assert.equal(
    (await call('POST', '/admin/v1/embeddings', { name: 'x1', table: 'nopk', column: 'body' })).json().code ?? '',
    'no_primary_key',
  );
  assert.equal(
    (await call('POST', '/admin/v1/embeddings', { name: 'x2', table: 'notes', column: 'id' })).statusCode,
    400,
  );
  assert.equal(
    (await call('POST', '/admin/v1/embeddings', { name: 'x3', schema: 'bauta', table: 'audit_log', column: 'action' }))
      .statusCode,
    400,
  );
  assert.equal(
    (await call('POST', '/admin/v1/embeddings', { name: 'notes2', table: 'notes', column: 'body' })).statusCode,
    409,
  );
  assert.equal(
    (await call('POST', '/admin/v1/embeddings', { name: 'Bad-Name', table: 'notes', column: 'body' })).statusCode,
    400,
  );
});

test('hybrid search: a Norwegian query finds the English row and an English query the Norwegian one', async () => {
  const dog = (await call('POST', `/admin/v1/embeddings/${jobId}/search`, { query: 'hund' })).json();
  assert.equal(dog.semantic, true);
  assert.equal(dog.results[0].key, '2', JSON.stringify(dog.results));
  assert.equal(dog.results[0].text_rank, null, 'found by meaning, not by the word');
  assert.equal(dog.results.length, 1, 'only close matches: unrelated rows are left out');
  assert.ok(dog.results[0].similarity >= 0.25 && dog.results[0].similarity <= 1);
  assert.equal(dog.min_similarity, 0.25);
  const car = (await call('POST', `/admin/v1/embeddings/${jobId}/search`, { query: 'red car' })).json();
  assert.equal(car.results[0].key, '1');
  const both = (await call('POST', `/admin/v1/embeddings/${jobId}/search`, { query: 'PostgreSQL indexes' })).json();
  assert.equal(both.results[0].key, '4');
  assert.ok(
    both.results[0].semantic_rank === 1 && both.results[0].text_rank === 1,
    'both rankings agree, so RRF puts it first',
  );
  assert.ok(Math.abs(both.results[0].score - 2 / 61) < 1e-9, 'score is 1/(60+1) twice');
  assert.ok(seen.includes('query: PostgreSQL indexes'), 'queries carry the query prefix');
});

test('the close-match threshold: per request, per index, and words still match below it', async () => {
  // Above every similarity: no semantic matches, but a word match still counts.
  const strict = (
    await call('POST', `/admin/v1/embeddings/${jobId}/search`, { query: 'PostgreSQL', min_similarity: 0.99 })
  ).json();
  assert.equal(strict.results.length, 1);
  assert.equal(strict.results[0].key, '4');
  assert.equal(strict.results[0].similarity, null);
  assert.equal(strict.results[0].text_rank, 1);
  // Zero lets every row with a vector in (ranked), as before the threshold.
  const all = (await call('POST', `/admin/v1/embeddings/${jobId}/search`, { query: 'hund', min_similarity: 0 })).json();
  assert.equal(all.results.length, 4);
  assert.equal(all.results[0].key, '2');
  assert.equal(
    (await call('PATCH', `/admin/v1/embeddings/${jobId}`, { min_similarity: 0.99 })).json().min_similarity,
    0.99,
  );
  assert.equal(
    (await call('POST', `/admin/v1/embeddings/${jobId}/search`, { query: 'hund' })).json().results.length,
    0,
  );
  assert.equal((await call('PATCH', `/admin/v1/embeddings/${jobId}`, { min_similarity: -1 })).statusCode, 400);
  await call('PATCH', `/admin/v1/embeddings/${jobId}`, { min_similarity: 0.25 });
});

test('large tables: a full-text GIN index is built on the column and the planner uses it', async () => {
  let valid = false;
  for (let i = 0; i < 50 && !valid; i++) {
    const r = await sql(
      `SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname LIKE 'bauta_fts_%'`,
    );
    valid = r.rows[0]?.indisvalid === true;
    if (!valid) await new Promise((r2) => setTimeout(r2, 100));
  }
  assert.ok(valid, 'the GIN index exists and is valid');
  const c = await s.ctx.db.pool.connect();
  try {
    await c.query('BEGIN; SET LOCAL enable_seqscan = off');
    const plan = (
      await c.query(
        `EXPLAIN SELECT 1 FROM public.notes s WHERE to_tsvector('simple'::regconfig, (s.body)::text) @@ websearch_to_tsquery('simple'::regconfig, 'dog')`,
      )
    ).rows
      .map((r) => r['QUERY PLAN'])
      .join('\n');
    assert.match(plan, /bauta_fts_/, plan);
    await c.query('ROLLBACK');
  } finally {
    c.release();
  }
  const list = (await call('GET', '/admin/v1/embeddings')).json();
  const hasPgvector = list.service.pgvector;
  assert.equal(list.indexes[0].vector_search, hasPgvector ? 'hnsw' : 'exact');
});

test('a table whose primary key has two columns', async () => {
  await sql(`CREATE TABLE public.pairs (region text, n int, body text, PRIMARY KEY (region, n))`);
  await sql(
    `INSERT INTO public.pairs VALUES ('no', 1, 'Hunden løper'), ('no', 2, 'Snø i dag'), ('se', 1, 'The dog runs')`,
  );
  const r = await call('POST', '/admin/v1/embeddings', { name: 'pairs', table: 'pairs', column: 'body' });
  assert.equal(r.statusCode, 201, r.body);
  const id = r.json().id;
  await drain();
  const keys = (await sql(`SELECT row_key FROM bauta.embeddings WHERE job_id = $1 ORDER BY row_key`, [id])).rows.map(
    (x) => x.row_key,
  );
  assert.deepEqual(keys, ['["no", 1]', '["no", 2]', '["se", 1]']);
  const hit = (await call('POST', `/admin/v1/embeddings/${id}/search`, { query: 'dog', min_similarity: 0.3 })).json();
  assert.deepEqual(hit.results.map((x: { key: string }) => x.key).sort(), ['["se", 1]']);
  assert.equal(hit.results[0].row.region, 'se');
  await sql(`UPDATE public.pairs SET body = 'En hund' WHERE region = 'no' AND n = 2`);
  await drain();
  const two = (await call('POST', `/admin/v1/embeddings/${id}/search`, { query: 'dog', min_similarity: 0.3 })).json();
  assert.ok(
    two.results.some((x: { key: string }) => x.key === '["no", 2]'),
    'the changed row is re-embedded',
  );
  await sql(`DELETE FROM public.pairs WHERE region = 'se'`);
  assert.equal((await sql(`SELECT count(*)::int AS n FROM bauta.embeddings WHERE job_id = $1`, [id])).rows[0].n, 2);
  assert.equal((await call('DELETE', `/admin/v1/embeddings/${id}`)).statusCode, 204);
});

test('changed rows are re-embedded, unchanged updates are not, deleted rows lose their vector', async () => {
  const before = seen.length;
  await sql(`UPDATE public.notes SET owner = 'c' WHERE id = 2`);
  assert.equal(
    (await sql(`SELECT count(*)::int AS n FROM bauta.embedding_queue`)).rows[0].n,
    0,
    'another column changed: nothing to do',
  );
  await sql(`UPDATE public.notes SET body = 'Min katt sover' WHERE id = 2`);
  await drain();
  assert.equal(seen.length, before + 1);
  const cat = (await call('POST', `/admin/v1/embeddings/${jobId}/search`, { query: 'cat' })).json();
  assert.equal(cat.results[0].key, '2', 'the new text (katt → cat) is what is searched now');
  await sql(`DELETE FROM public.notes WHERE id = 3`);
  assert.equal((await sql(`SELECT count(*)::int AS n FROM bauta.embeddings WHERE row_key = '3'`)).rows[0].n, 0);
  await sql(`UPDATE public.notes SET id = 30 WHERE id = 4`);
  assert.equal(
    (await sql(`SELECT count(*)::int AS n FROM bauta.embeddings WHERE row_key = '4'`)).rows[0].n,
    0,
    'a new key drops the old vector',
  );
  await drain();
  assert.equal((await sql(`SELECT count(*)::int AS n FROM bauta.embeddings WHERE row_key = '30'`)).rows[0].n, 1);
});

test('when the model is unavailable, writes still work, entries back off, and they recover later', async () => {
  failNext = 1000;
  await sql(`INSERT INTO public.notes VALUES (6, 'Huset ved sjøen', 'a')`);
  assert.equal(await workerOf().tick(), 0);
  const q = (
    await sql(`SELECT attempts, next_at > now() AS later, last_error FROM bauta.embedding_queue WHERE row_key = '6'`)
  ).rows[0];
  assert.equal(q.attempts, 1);
  assert.equal(q.later, true, 'backed off');
  assert.match(q.last_error, /503/);
  const list = (await call('GET', '/admin/v1/embeddings')).json();
  assert.match(list.indexes[0].last_error, /503/);
  // Search still answers, with full-text ranking alone, and says so.
  const r = (await call('POST', `/admin/v1/embeddings/${jobId}/search`, { query: 'bil' })).json();
  assert.equal(r.semantic, false);
  assert.match(r.reason, /503/);
  assert.equal(r.results[0].key, '1');
  failNext = 0;
  await sql(`UPDATE bauta.embedding_queue SET next_at = now()`);
  await drain();
  assert.equal((await sql(`SELECT count(*)::int AS n FROM bauta.embedding_queue`)).rows[0].n, 0);
  assert.equal((await call('GET', '/admin/v1/embeddings')).json().indexes[0].last_error, null, 'the error clears');
});

test('an entry left by a crashed worker is taken again once its lease runs out; a change during work keeps the entry', async () => {
  await sql(`INSERT INTO public.notes VALUES (7, 'Fjell og snø', 'a')`);
  await sql(`UPDATE bauta.embedding_queue SET claimed_until = now() + interval '1 hour' WHERE row_key = '7'`);
  assert.equal(await workerOf().tick(), 0, 'still leased');
  await sql(`UPDATE bauta.embedding_queue SET claimed_until = now() - interval '1 second' WHERE row_key = '7'`);
  assert.equal(await workerOf().tick(), 1, 'lease expired: recovered');
  // The row changes while its vector is being made: that vector is stored, and the entry stays
  // for the new text.
  await sql(`UPDATE public.notes SET body = 'Bil i snø' WHERE id = 7`);
  duringRequest = async () => {
    await sql(`UPDATE public.notes SET body = 'Hund i snø' WHERE id = 7`);
  };
  assert.equal(await workerOf().tick(), 1);
  assert.equal(
    (await sql(`SELECT count(*)::int AS n FROM bauta.embedding_queue WHERE row_key = '7'`)).rows[0].n,
    1,
    'kept for the newer text',
  );
  await drain();
  assert.equal(seen.at(-1), 'passage: Hund i snø');
  assert.equal((await sql(`SELECT count(*)::int AS n FROM bauta.embedding_queue`)).rows[0].n, 0);
});

test('re-embed queues every row again', async () => {
  const r = await call('POST', `/admin/v1/embeddings/${jobId}/reembed`);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().queued, 6);
  await drain();
  assert.equal((await sql(`SELECT count(*)::int AS n FROM bauta.embedding_queue`)).rows[0].n, 0);
});

test('the public search API reads rows with the caller role, so row level security applies', async () => {
  await sql(`ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY`);
  await sql(`GRANT SELECT ON public.notes TO anon`);
  await sql(`CREATE POLICY only_a ON public.notes FOR SELECT TO anon USING (owner = 'a')`);
  const anon = await s.ctx.jwt.anonKey;
  const h = { apikey: anon, authorization: `Bearer ${anon}` };
  const r = await call('POST', '/search/v1/notes', { query: 'PostgreSQL indexes' }, h);
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(
    r.json().results.every((x: { row: { owner: string } }) => x.row.owner === 'a'),
    'row 30 (owner b) is filtered out',
  );
  assert.equal((await call('POST', '/search/v1/nothere', { query: 'x' }, h)).statusCode, 404);
  await sql(`REVOKE SELECT ON public.notes FROM anon`);
  assert.equal((await call('POST', '/search/v1/notes', { query: 'x' }, h)).statusCode, 403);
});

test('deleting an index removes its trigger and vectors and leaves the table alone', async () => {
  assert.equal((await call('DELETE', `/admin/v1/embeddings/${jobId}`)).statusCode, 204);
  assert.equal((await sql(`SELECT count(*)::int AS n FROM bauta.embeddings`)).rows[0].n, 0);
  assert.equal((await sql(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname LIKE 'bauta_embed_%'`)).rows[0].n, 0);
  assert.ok((await sql(`SELECT count(*)::int AS n FROM public.notes`)).rows[0].n >= 5);
  await sql(`INSERT INTO public.notes VALUES (8, 'still writable', 'a')`);
});

test('the audit log records index changes', async () => {
  const actions = (
    await sql(`SELECT action FROM bauta.audit_log WHERE action LIKE 'embeddings.%' AND target = 'notes' ORDER BY id`)
  ).rows.map((r) => r.action);
  assert.deepEqual(actions, [
    'embeddings.create',
    'embeddings.update',
    'embeddings.update',
    'embeddings.reembed',
    'embeddings.delete',
  ]);
});

test(
  'real model (multilingual-e5-small): Norwegian and English find each other',
  { skip: !process.env.EMBEDDINGS_TEST_URL },
  async () => {
    const { embed } = await import('../../src/search/embeddings.js');
    const cfg = {
      url: process.env.EMBEDDINGS_TEST_URL,
      model: 'intfloat/multilingual-e5-small',
      dimensions: 384,
      batch: 8,
      intervalMs: 1000,
      timeoutMs: 60_000,
      minSimilarity: 0.8,
    };
    const docs = [
      'passage: Hunden løper i parken',
      'passage: The stock market fell sharply today',
      'passage: Oppskrift på norske vafler',
    ];
    const [q1, q2] = await embed(cfg, ['query: a dog running in a park', 'query: waffle recipe']);
    const d = await embed(cfg, docs);
    const cos = (a: number[], b: number[]) =>
      a.reduce((s2, x, i) => s2 + x * b[i], 0) / Math.hypot(...a) / Math.hypot(...b);
    const best = (q: number[]) => d.map((v, i) => [cos(q, v), i] as const).sort((a, b) => b[0] - a[0])[0][1];
    assert.equal(best(q1), 0);
    assert.equal(best(q2), 2);
  },
);
