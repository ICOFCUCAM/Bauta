import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { toMarkdown, validCells } from '../../src/admin/notebooks.js';
import { freshServer, newIp } from './helpers.js';

/** Notebooks (gap batch 8): markdown and SQL cells with stored results, private or shared. */
let s: Server;
let service: string;
let alice: string;
let bob: string;

const call = (method: string, url: string, key: string, payload?: object) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: { apikey: key }, remoteAddress: newIp() });

before(async () => {
  s = await freshServer('bauta_test_notebooks');
  service = await s.ctx.jwt.serviceKey;
  const token = async (name: string, scopes: string[]) =>
    JSON.parse((await call('POST', '/admin/v1/tokens', service, { name, scopes })).body).token as string;
  alice = await token('alice', ['sql:read']);
  bob = await token('bob', ['sql:read']);
});

after(async () => {
  await s?.close();
});

const result = (rows: unknown[][]) => ({
  ran_at: new Date().toISOString(),
  duration_ms: 3,
  results: [{ command: 'SELECT', row_count: rows.length, columns: ['n'], rows }],
});

test('a notebook keeps markdown and SQL cells with their last results', async () => {
  let r = await call('POST', '/admin/v1/notebooks', alice, { name: 'Weekly signups' });
  assert.equal(r.statusCode, 201, r.body);
  const nb = r.json();
  assert.equal(nb.shared, false);
  assert.deepEqual(
    nb.cells.map((c: { type: string }) => c.type),
    ['markdown', 'sql'],
    'starts with a heading and a query',
  );

  // Running a cell is the SQL editor's job; its answer is stored with the cell.
  const run = await call('POST', '/admin/v1/sql', alice, { query: 'select 41 + 1 as n', read_only: true });
  assert.equal(run.statusCode, 200, run.body);
  const ran = run.json();
  const cells = [
    { id: 'intro', type: 'markdown', source: '## Signups\n\nCounted **daily**.' },
    {
      id: 'q1',
      type: 'sql',
      source: 'select 41 + 1 as n',
      result: { ran_at: new Date().toISOString(), duration_ms: ran.duration_ms, results: ran.results },
    },
  ];
  r = await call('PUT', `/admin/v1/notebooks/${nb.id}`, alice, { cells, version: nb.updated_at });
  assert.equal(r.statusCode, 200, r.body);
  const saved = r.json();
  assert.deepEqual(saved.cells[1].result.results[0].rows, [[42]]);
  assert.equal(saved.cells[1].read_only, true, 'SQL cells are read-only unless switched');

  // A save from an older copy is refused rather than overwriting the newer one.
  r = await call('PUT', `/admin/v1/notebooks/${nb.id}`, alice, { name: 'Renamed', version: nb.updated_at });
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().code, 'stale');

  const md = await call('GET', `/admin/v1/notebooks/${nb.id}/markdown`, alice);
  assert.equal(md.statusCode, 200);
  assert.match(md.headers['content-type'] as string, /text\/markdown/);
  assert.match(md.headers['content-disposition'] as string, /Weekly-signups\.md/);
  assert.match(md.body, /^# Weekly signups\n/);
  assert.match(md.body, /```sql\nselect 41 \+ 1 as n\n```/);
  assert.match(md.body, /\| n \|\n\| --- \|\n\| 42 \|/);

  const list = (await call('GET', '/admin/v1/notebooks?q=signups', alice)).json();
  assert.equal(list.length, 1);
  assert.equal(list[0].cells, 2);
  assert.equal(list[0].sql_cells, 1);
  assert.equal('cells' in list[0] && typeof list[0].cells, 'number', 'the list leaves the cells out');
});

test('private until shared; anyone may edit a shared one, only its owner shares or deletes it', async () => {
  const nb = (await call('POST', '/admin/v1/notebooks', alice, { name: 'Runbook' })).json();
  assert.equal((await call('GET', `/admin/v1/notebooks/${nb.id}`, bob)).statusCode, 404);
  assert.equal((await call('GET', '/admin/v1/notebooks', bob)).json().length, 0);

  assert.equal((await call('PUT', `/admin/v1/notebooks/${nb.id}`, alice, { shared: true })).statusCode, 200);
  const seen = await call('GET', `/admin/v1/notebooks/${nb.id}`, bob);
  assert.equal(seen.statusCode, 200);
  let r = await call('PUT', `/admin/v1/notebooks/${nb.id}`, bob, {
    cells: [{ id: 'a', type: 'markdown', source: 'Step 1: check the queue.' }],
  });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().updated_by !== r.json().owner, true);
  assert.equal((await call('PUT', `/admin/v1/notebooks/${nb.id}`, bob, { shared: false })).statusCode, 403);
  assert.equal((await call('DELETE', `/admin/v1/notebooks/${nb.id}`, bob)).statusCode, 403);

  // Bob takes a private copy of his own.
  r = await call('POST', `/admin/v1/notebooks/${nb.id}/duplicate`, bob);
  assert.equal(r.statusCode, 201);
  assert.equal(r.json().name, 'Runbook (copy)');
  assert.equal(r.json().shared, false);

  assert.equal((await call('DELETE', `/admin/v1/notebooks/${nb.id}`, alice)).statusCode, 204);
  assert.equal((await call('GET', `/admin/v1/notebooks/${nb.id}`, bob)).statusCode, 404);
});

test('cells are checked: types, ids, sizes and result shapes', async () => {
  const bad = async (cells: unknown) =>
    (await call('POST', '/admin/v1/notebooks', alice, { name: 'x', cells })).statusCode;
  assert.equal(await bad([{ id: 'a', type: 'python', source: '' }]), 400);
  assert.equal(await bad([{ id: 'a b', type: 'sql', source: '' }]), 400);
  assert.equal(
    await bad([
      { id: 'a', type: 'sql', source: '' },
      { id: 'a', type: 'sql', source: '' },
    ]),
    400,
  );
  assert.equal(await bad([{ id: 'a', type: 'sql', source: 'select 1', result: { ran_at: 'yesterday' } }]), 400);
  assert.equal(await bad(Array.from({ length: 201 }, (_, i) => ({ id: `c${i}`, type: 'markdown', source: '' }))), 400);
  const huge = 'x'.repeat(200_000);
  assert.equal(await bad(Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, type: 'markdown', source: huge }))), 413);
  // Results are capped at 500 rows each and marked as cut short.
  const [c] = validCells([
    {
      id: 'q',
      type: 'sql',
      source: 'select',
      result: result(Array.from({ length: 600 }, (_, i) => [i])),
    },
  ]);
  assert.equal(c.result!.results![0].rows.length, 500);
  assert.equal(c.result!.results![0].truncated, true);
  // Pipes and newlines in values don't break the Markdown table.
  const md = toMarkdown({
    name: 'n',
    description: null,
    cells: [{ id: 'q', type: 'sql', source: 'select', result: result([['a|b\nc']]) }],
  });
  assert.match(md, /\| a\\\|b c \|/);
  // A token that may only read SQL can't run a writing cell.
  const w = await call('POST', '/admin/v1/sql', alice, { query: 'create table t (id int)' });
  assert.equal(w.statusCode, 403);
});
