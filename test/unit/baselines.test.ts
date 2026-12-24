import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judge, MIN_HISTORY, WINDOW_MS, type Series } from '../../src/observability/baselines.js';

const lastBin = 1_000 * WINDOW_MS;
function series(
  perWindow: (i: number) => { n: number; err: number },
  windows: number,
  current: { n: number; err: number },
  key = 'GET /rest/v1/:table',
): Series {
  const history = new Map<number, { n: number; err: number }>();
  for (let i = 0; i < windows; i++) {
    const w = perWindow(i);
    if (w.n) history.set(lastBin - i * WINDOW_MS, w);
  }
  return { subject: 'route', key, first: lastBin - (windows - 1) * WINDOW_MS, history, current };
}

test('steady traffic within its norm is normal', () => {
  const s = series((i) => ({ n: 100 + (i % 7), err: 1 }), 200, { n: 110, err: 1 });
  const r = judge(s, lastBin);
  assert.equal(r.norm.windows, 200);
  assert.ok(Math.abs(r.norm.mean - 103) < 1);
  assert.deepEqual(r.anomalies, []);
});

test('a burst far above the norm is flagged, an error at eight spreads', () => {
  const s = series((i) => ({ n: 100 + (i % 7), err: 0 }), 200, { n: 500, err: 0 });
  const [a] = judge(s, lastBin).anomalies;
  assert.equal(a.metric, 'requests');
  assert.equal(a.level, 'error');
  // A modest rise is not.
  assert.deepEqual(
    judge(
      series((i) => ({ n: 100 + (i % 7), err: 0 }), 200, { n: 140, err: 0 }),
      lastBin,
    ).anomalies,
    [],
  );
});

test('quiet windows count: a route used now and then is judged against its real average', () => {
  // 20 requests every 10th window: mean 2 per window.
  const s = series((i) => ({ n: i % 10 === 0 ? 20 : 0, err: 0 }), 200, { n: 25, err: 0 });
  const r = judge(s, lastBin);
  assert.ok(Math.abs(r.norm.mean - 2) < 0.01);
  assert.deepEqual(r.anomalies, [], 'within its usual spread');
});

test('errors well above the usual share are flagged', () => {
  const s = series(() => ({ n: 200, err: 2 }), 200, { n: 200, err: 80 });
  const [a] = judge(s, lastBin).anomalies;
  assert.equal(a.metric, 'errors');
  assert.equal(a.current, 0.4);
  assert.equal(a.level, 'warn');
  // A few errors are not enough to judge.
  assert.deepEqual(
    judge(
      series(() => ({ n: 200, err: 0 }), 200, { n: 5, err: 5 }),
      lastBin,
    ).anomalies,
    [],
  );
});

test('under 24 hours of history it is still learning, but a busy new token is flagged', () => {
  const young = series(() => ({ n: 10, err: 0 }), MIN_HISTORY - 1, { n: 1000, err: 0 });
  assert.deepEqual(judge(young, lastBin).anomalies, []);
  const fresh: Series = {
    subject: 'credential',
    key: 'token:abc',
    first: lastBin + WINDOW_MS,
    history: new Map(),
    current: { n: 150, err: 0 },
  };
  assert.equal(judge(fresh, lastBin).anomalies[0].metric, 'new');
  const anon: Series = { ...fresh, key: 'role:anon' };
  assert.deepEqual(judge(anon, lastBin).anomalies, []);
});
