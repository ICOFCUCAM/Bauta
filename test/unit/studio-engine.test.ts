import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

// Studio's engine (studio/app/engine) is plain browser JavaScript; the cache and the list maths
// have no DOM in them, so they run here as they do in the browser.
// Imported by a computed path: they are checked JavaScript with no declarations for the test build.
const engine = (f: string): Promise<any> => import(new URL(`../../studio/app/engine/${f}`, import.meta.url).href);
const q = await engine('query.js');
const { visibleRange } = await engine('components.js');

let now = 1_000_000;
q.setClock(() => now);
const deferred = <T>() => {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
};

test('requests for the same key share one fetch, and fresh data is not fetched again', async () => {
  q.clearCache();
  let calls = 0;
  const fetcher = async () => ++calls;
  const [a, b] = await Promise.all([q.query('k1', fetcher), q.query('k1', fetcher)]);
  assert.equal(calls, 1);
  assert.equal(a, 1);
  assert.equal(b, 1);
  assert.equal(await q.query('k1', fetcher), 1, 'still fresh');
  now += 20_000;
  assert.equal(await q.query('k1', fetcher), 2, 'stale: fetched again');
});

test('a failed fetch keeps the data shown and sets the error; loading is only for no data', async () => {
  q.clearCache();
  const e = q.entryFor('k2', async () => 'first');
  const p = q.fetchEntry(e);
  assert.equal(e.loading.value, true);
  await p;
  assert.equal(e.loading.value, false);
  e.fetcher = async () => {
    throw new Error('down');
  };
  const again = q.fetchEntry(e, { force: true });
  assert.equal(e.loading.value, false, 'data is already shown');
  assert.equal(e.fetching.value, true);
  await assert.rejects(again, /down/);
  assert.equal(e.data.value, 'first');
  assert.equal(e.error.value?.message, 'down');
  assert.equal(e.fetching.value, false);
});

test('an older fetch that ends after a newer one does not overwrite it', async () => {
  q.clearCache();
  const slow = deferred<string>();
  const e = q.entryFor('k3', () => slow.promise);
  void q.fetchEntry(e);
  e.fetcher = async () => 'new';
  await q.fetchEntry(e, { force: true });
  slow.resolve('old');
  await slow.promise;
  assert.equal(e.data.value, 'new');
});

test('an edit is shown at once, rolled back if refused, refetched if accepted', async () => {
  q.clearCache();
  let server = ['a', 'b'];
  const e = q.entryFor('list', async () => [...server]);
  const release = q.retain(e);
  await q.fetchEntry(e);
  const gate = deferred<void>();
  const refused = q.mutate({
    key: 'list',
    optimistic: (old: string[] | undefined) => (old ?? []).filter((x: string) => x !== 'a'),
    run: async () => {
      await gate.promise;
      throw new Error('not allowed');
    },
  });
  assert.deepEqual(e.data.value, ['b'], 'shown before the server answers');
  gate.resolve();
  await assert.rejects(refused, /not allowed/);
  assert.deepEqual(e.data.value, ['a', 'b'], 'rolled back');

  await q.mutate({
    key: 'list',
    optimistic: (old: string[] | undefined) => [...(old ?? []), 'c'],
    run: async () => {
      server = ['a', 'b', 'c', 'd'];
    },
  });
  assert.deepEqual(e.data.value, ['a', 'b', 'c', 'd'], 'the server copy after the edit');
  release();
});

test('an edit drops the result of a fetch that started before it', async () => {
  q.clearCache();
  const e = q.entryFor('k4', async () => 1);
  await q.fetchEntry(e);
  const slow = deferred<number>();
  e.fetcher = () => slow.promise;
  void q.fetchEntry(e, { force: true }).catch(() => {});
  await q.mutate({ key: 'k4', optimistic: () => 99, run: async () => {} });
  slow.resolve(5);
  await slow.promise;
  assert.notEqual(e.data.value, 5, 'the pre-edit fetch did not land');
  assert.equal(e.fetching.value, false);
});

test('invalidate refetches the keys in use, by prefix; sign-out clears everything', async () => {
  q.clearCache();
  let n = 0;
  const used = q.entryFor('auth/users', async () => ++n);
  const unused = q.entryFor('auth/other', async () => ++n);
  const other = q.entryFor('storage/x', async () => ++n);
  const release = q.retain(used);
  await Promise.all([q.fetchEntry(used), q.fetchEntry(unused), q.fetchEntry(other)]);
  const before = n;
  await q.invalidate('auth/');
  assert.equal(n, before + 1, 'only the entry in use is fetched now');
  assert.ok(q.isStale(unused), 'the other auth entry is stale, fetched when next used');
  assert.ok(!q.isStale(other));
  release();
  q.clearCache();
  assert.equal(q.cacheSize(), 0);
});

test('the virtual list draws the rows in view plus a margin, never past the ends', () => {
  assert.deepEqual(visibleRange({ count: 1_000_000, rowHeight: 32, scrollTop: 0, viewport: 640 }), {
    first: 0,
    last: 28,
  });
  assert.deepEqual(visibleRange({ count: 1_000_000, rowHeight: 32, scrollTop: 32_000, viewport: 640, overscan: 2 }), {
    first: 998,
    last: 1022,
  });
  assert.deepEqual(visibleRange({ count: 10, rowHeight: 32, scrollTop: 0, viewport: 640 }), { first: 0, last: 10 });
});

test('Studio loads each page on first use: main.js imports no page module statically but sign-in', () => {
  const main = readFileSync(new URL('../../studio/app/main.js', import.meta.url), 'utf8');
  const statics = [...main.matchAll(/^import [^;]+? from '\.\/pages\/([a-z-]+)\.js';$/gms)].map((m) => m[1]);
  assert.deepEqual(statics, ['signin']);
  // Every page module (one that exports a page) is in the loader map.
  for (const f of readdirSync(new URL('../../studio/app/pages/', import.meta.url))) {
    if (!f.endsWith('.js') || f === 'signin.js') continue;
    const src = readFileSync(new URL(`../../studio/app/pages/${f}`, import.meta.url), 'utf8');
    if (!/export (async )?function \w+Page\b/.test(src)) continue;
    const viaPage = readdirSync(new URL('../../studio/app/pages/', import.meta.url)).some(
      (g) =>
        g !== f && readFileSync(new URL(`../../studio/app/pages/${g}`, import.meta.url), 'utf8').includes(`'./${f}'`),
    );
    assert.ok(main.includes(`import('./pages/${f}')`) || viaPage, f);
  }
});
