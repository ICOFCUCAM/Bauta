import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBackend, SharedCounters, type CounterBackend, type Delta } from '../../src/sentinel/counters.js';

const MIN = 60_000;

/** A store shared by several "servers" in one process, that can be made to fail. */
class FakeStore implements CounterBackend {
  readonly name = 'postgres' as const;
  failing = false;
  counts = new Map<string, number>();
  async push(deltas: Delta[]) {
    if (this.failing) throw new Error('store unreachable');
    const out = new Map<string, number>();
    for (const d of deltas) {
      const k = `${d.key}@${d.windowStart}`;
      this.counts.set(k, (this.counts.get(k) ?? 0) + d.delta);
      out.set(k, this.counts.get(k)!);
    }
    return out;
  }
  async reset(items: { key: string; windowStart: number }[]) {
    if (this.failing) throw new Error('store unreachable');
    for (const i of items) this.counts.delete(`${i.key}@${i.windowStart}`);
  }
  async cleanup() {}
  async close() {}
}

test('fixed windows aligned to the clock, with the time left until the window ends', () => {
  const c = new SharedCounters(new MemoryBackend(), 1000);
  const t0 = 10 * MIN + 15_000;
  assert.deepEqual(c.hit('rate:1.2.3.4', MIN, 1, t0), { count: 1, resetMs: 45_000 });
  assert.equal(c.hit('rate:1.2.3.4', MIN, 2, t0 + 1000).count, 3);
  assert.equal(c.peek('rate:1.2.3.4', MIN, t0 + 2000).count, 3);
  assert.equal(c.hit('rate:1.2.3.4', MIN, 1, 11 * MIN).count, 1, 'a new window starts at the minute');
  c.reset('rate:1.2.3.4', MIN, 11 * MIN);
  assert.equal(c.peek('rate:1.2.3.4', MIN, 11 * MIN).count, 0);
});

test('two servers see each other’s counts after a sync', async () => {
  const store = new FakeStore();
  const a = new SharedCounters(store, 1000);
  const b = new SharedCounters(store, 1000);
  const t = 5 * MIN;
  for (let i = 0; i < 30; i++) a.hit('login:acct:x', 15 * MIN, 1, t);
  for (let i = 0; i < 20; i++) b.hit('login:acct:x', 15 * MIN, 1, t);
  assert.equal(b.peek('login:acct:x', 15 * MIN, t).count, 20, 'before syncing, only its own');
  await a.sync(t);
  await b.sync(t);
  assert.equal(b.peek('login:acct:x', 15 * MIN, t).count, 50);
  b.hit('login:acct:x', 15 * MIN, 1, t);
  assert.equal(b.peek('login:acct:x', 15 * MIN, t).count, 51, 'shared total plus new local counts');
  assert.equal(a.peek('login:acct:x', 15 * MIN, t).count, 30, 'a has not synced since b counted');
  await a.sync(t);
  assert.equal(a.peek('login:acct:x', 15 * MIN, t).count, 50, 'reading a counter refreshes it at the next sync');
  await b.sync(t);
  await a.sync(t);
  assert.equal(a.peek('login:acct:x', 15 * MIN, t).count, 51, "b's newest count arrives with b's next sync");

  // A reset (successful sign-in) clears the count everywhere.
  b.reset('login:acct:x', 15 * MIN, t);
  await b.sync(t);
  a.hit('login:acct:x', 15 * MIN, 1, t);
  await a.sync(t);
  assert.equal(a.peek('login:acct:x', 15 * MIN, t).count, 1);
});

test('when the store fails, counting continues locally and catches up later', async () => {
  const store = new FakeStore();
  const logs: string[] = [];
  const c = new SharedCounters(store, 1000, (m) => logs.push(m));
  const t = 7 * MIN;
  c.hit('rate:ip', MIN, 5, t);
  store.failing = true;
  await c.sync(t);
  assert.equal(c.peek('rate:ip', MIN, t).count, 5, 'nothing lost');
  assert.equal(c.syncFailures, 1);
  assert.match(c.lastError!.message, /unreachable/);
  c.hit('rate:ip', MIN, 2, t);
  await c.sync(t + 100);
  assert.equal(c.lastError!.since, t, 'the failure start is kept');
  store.failing = false;
  await c.sync(t + 200);
  assert.equal(c.lastError, null);
  assert.equal(store.counts.get(`rate:ip@${7 * MIN}`), 7, 'all counts reach the store once it is back');
  assert.ok(logs.some((l) => /failed/.test(l)) && logs.some((l) => /recovered/.test(l)));
});

test('ended windows are dropped and not sent', async () => {
  const store = new FakeStore();
  const c = new SharedCounters(store, 1000);
  c.hit('401:ip', MIN, 3, 0);
  await c.sync(2 * MIN);
  assert.equal(store.counts.size, 0);
  assert.equal(c.peek('401:ip', MIN, 2 * MIN).count, 0);

  // A key a server only reads is fetched with a zero delta, which writes nothing new.
  const other = new SharedCounters(store, 1000);
  other.hit('rate:z', MIN, 4, 3 * MIN);
  await other.sync(3 * MIN);
  assert.equal(c.peek('rate:z', MIN, 3 * MIN).count, 0);
  await c.sync(3 * MIN);
  assert.equal(c.peek('rate:z', MIN, 3 * MIN).count, 4);
  assert.equal(store.counts.get(`rate:z@${3 * MIN}`), 4);
});
