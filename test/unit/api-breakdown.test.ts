import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientOf, tableOf } from '../../src/observability/breakdown.js';

test('clients are named by product and major version', () => {
  assert.equal(clientOf('supabase-js/2.45.1'), 'supabase-js/2');
  assert.equal(clientOf('curl/8.5.0'), 'curl/8');
  assert.equal(
    clientOf('Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'),
    'Chrome/131',
  );
  assert.equal(
    clientOf('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36 Edg/130.0.2849.68'),
    'Edge/130',
  );
  assert.equal(
    clientOf('Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1'),
    'Safari/18',
  );
  assert.equal(clientOf('python-httpx/0.27.0'), 'python-httpx/0');
  assert.equal(clientOf('MyApp/3.1 (build 7)'), 'MyApp/3');
  assert.equal(clientOf(''), '(none)');
  assert.equal(clientOf(undefined), '(none)');
  assert.equal(clientOf('!!!'), '(other)');
});

test('tables, RPC functions and buckets are told apart; other routes have none', () => {
  assert.equal(tableOf('/rest/v1/:table', { table: 'todos' }), 'todos');
  assert.equal(tableOf('/rest/v1/rpc/:fn', { fn: 'search' }), 'rpc:search');
  assert.equal(tableOf('/storage/v1/object/:bucket/*', { bucket: 'avatars', '*': 'a.png' }), 'bucket:avatars');
  assert.equal(tableOf('/storage/v1/bucket/:id', { id: 'avatars' }), 'bucket:avatars');
  assert.equal(tableOf('/auth/v1/token', {}), null);
  assert.equal(tableOf('/rest/v1/:table', undefined), null);
});

test('literals are removed from SQL shown to the assistant when row values are not shared', async () => {
  const { stripLiterals } = await import('../../src/ai/assistant.js');
  assert.equal(
    stripLiterals("select * from t where a = 'it''s' and b = 42 and c = -1.5"),
    "select * from t where a = '?' and b = ? and c = ?",
  );
  assert.equal(
    stripLiterals('select $1, t2.c3 from t2 where x = $$secret$$'),
    "select $1, t2.c3 from t2 where x = '?'",
  );
  assert.equal(stripLiterals('select "col1" from t limit 10'), 'select "col1" from t limit ?');
});
