import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forecast, forecastStatus, trafficStatus } from '../../src/observability/command.js';

const H = 3600_000;
const NOW = Date.UTC(2026, 11, 24, 12);
/** Hourly points ending now: value(hoursAgo). */
const hourly = (hours: number, value: (ago: number) => number) =>
  Array.from({ length: hours }, (_, i) => {
    const ago = hours - 1 - i;
    return { t: NOW - ago * H, v: value(ago) };
  });

test('a falling line reaches zero when the slope says', () => {
  // 100 GB free, losing 2 GB a day, measured hourly for 3 days: 50 days left.
  const pts = hourly(72, (ago) => 100e9 + (2e9 / 24) * ago);
  const f = forecast(pts, 0, NOW);
  assert.ok(f.per_day !== null && Math.abs(f.per_day + 2e9) < 1e3, `slope ${f.per_day}`);
  assert.ok(f.days_left !== null && Math.abs(f.days_left - 50) < 0.2, `days ${f.days_left}`);
  assert.equal(f.current, 100e9);
  assert.equal(forecastStatus(f.days_left, true), 'ok');
});

test('a rising line reaches its limit; status follows the days left', () => {
  // 80 connections growing 4 a day toward 100: 5 days.
  const f = forecast(
    hourly(48, (ago) => 80 - (4 / 24) * ago),
    100,
    NOW,
  );
  assert.ok(f.days_left !== null && Math.abs(f.days_left - 5) < 0.1, `days ${f.days_left}`);
  assert.equal(forecastStatus(f.days_left, true), 'fail');
  assert.equal(forecastStatus(20, true), 'warn');
});

test('moving away from the limit, or flat, has no date', () => {
  const away = forecast(
    hourly(48, (ago) => 50 + ago),
    100,
    NOW,
  );
  assert.equal(away.days_left, null);
  assert.equal(away.reason, 'Not moving toward the limit');
  const flat = forecast(
    hourly(48, () => 7),
    0,
    NOW,
  );
  assert.equal(flat.days_left, null);
  assert.equal(flat.per_day, 0);
});

test('without a limit it projects 30 days', () => {
  const f = forecast(
    hourly(48, (ago) => 1000 - 10 * ago),
    null,
    NOW,
  );
  assert.ok(f.per_day !== null && Math.abs(f.per_day - 240) < 1e-6);
  assert.ok(f.projected_30d !== null && Math.abs(f.projected_30d - (1000 + 240 * 30)) < 1e-6);
  assert.equal(f.days_left, null);
});

test('less than a day of history gives no forecast', () => {
  const f = forecast(
    hourly(20, (ago) => ago),
    0,
    NOW,
  );
  assert.equal(f.per_day, null);
  assert.equal(f.reason, 'Needs at least 24 hours of history');
  assert.equal(f.history_hours, 19);
  assert.equal(forecastStatus(null, false), 'unknown');
  assert.equal(forecast([], 0, NOW).current, null);
});

test('traffic status: idle without requests, thresholds on server errors', () => {
  assert.equal(trafficStatus(0, 0), 'idle');
  assert.equal(trafficStatus(1000, 10), 'ok');
  assert.equal(trafficStatus(1000, 11), 'warn');
  assert.equal(trafficStatus(1000, 51), 'fail');
});
