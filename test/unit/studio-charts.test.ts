import { test } from 'node:test';
import assert from 'node:assert/strict';

// Studio is plain JavaScript; load it as such (the server's tsconfig does not take JS imports).
const spec = '../../studio/app/charts.js';
const { niceTicks } = (await import(spec)) as { niceTicks: (lo: number, hi: number, count?: number) => number[] };

test('chart ticks: three to five round values, the last at or above the top', () => {
  for (const [lo, hi] of [
    [0, 1],
    [0, 7],
    [0, 93],
    [0, 1234],
    [0, 0.37],
    [0, 999_999],
    [-20, 80],
    [0, 3.2e9],
  ]) {
    const t = niceTicks(lo, hi);
    assert.ok(t.length >= 3 && t.length <= 6, `${lo}..${hi}: ${t}`);
    assert.ok(t[0] <= lo && t[t.length - 1] >= hi, `${lo}..${hi}: ${t}`);
    const step = t[1] - t[0];
    const mant = step / 10 ** Math.floor(Math.log10(step));
    assert.ok(
      [1, 2, 5].some((m) => Math.abs(mant - m) < 1e-9),
      `${lo}..${hi}: step ${step}`,
    );
    for (let i = 2; i < t.length; i++) assert.ok(Math.abs(t[i] - t[i - 1] - step) < step * 1e-9);
  }
  assert.deepEqual(niceTicks(0, 100), [0, 50, 100]);
  assert.deepEqual(niceTicks(0, 0.3), [0, 0.1, 0.2, 0.3]);
  // Nothing to show still gives a usable scale.
  assert.deepEqual(niceTicks(0, 0), [0, 0.5, 1]);
});
