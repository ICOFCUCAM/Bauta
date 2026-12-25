import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prefixesFor, rrf, RRF_K } from '../../src/search/embeddings.js';

test('multilingual-e5 models get query and passage prefixes; others get none', () => {
  assert.deepEqual(prefixesFor('intfloat/multilingual-e5-small'), { query: 'query: ', passage: 'passage: ' });
  assert.deepEqual(prefixesFor('intfloat/e5-base-v2'), { query: 'query: ', passage: 'passage: ' });
  assert.deepEqual(prefixesFor('nomic-embed-text'), { query: '', passage: '' });
  assert.deepEqual(prefixesFor('BAAI/bge-small-en'), { query: '', passage: '' });
});

test('Reciprocal Rank Fusion adds 1/(k + rank) across lists', () => {
  const fused = rrf([
    ['a', 'b', 'c'],
    ['c', 'a'],
  ]);
  assert.deepEqual(
    fused.map((f) => f.key),
    ['a', 'c', 'b'],
  );
  assert.ok(Math.abs(fused[0].score - (1 / (RRF_K + 1) + 1 / (RRF_K + 2))) < 1e-12);
  assert.ok(Math.abs(fused[2].score - 1 / (RRF_K + 2)) < 1e-12);
  assert.deepEqual(rrf([[], []]), []);
  // Ties break by key, so results are stable.
  assert.deepEqual(
    rrf([['y'], ['x']]).map((f) => f.key),
    ['x', 'y'],
  );
});
