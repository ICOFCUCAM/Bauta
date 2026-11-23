import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextRun, parseCron } from '../../src/functions/cron.js';

const at = (iso: string) => new Date(iso);
const next = (expr: string, after: string) => nextRun(parseCron(expr), at(after)).toISOString();

test('common schedules', () => {
  assert.equal(next('* * * * *', '2026-11-23T10:15:30Z'), '2026-11-23T10:16:00.000Z');
  assert.equal(next('*/15 * * * *', '2026-11-23T10:15:00Z'), '2026-11-23T10:30:00.000Z');
  assert.equal(next('0 2 * * *', '2026-11-23T10:15:00Z'), '2026-11-24T02:00:00.000Z');
  assert.equal(next('@hourly', '2026-11-23T10:15:00Z'), '2026-11-23T11:00:00.000Z');
  assert.equal(next('@daily', '2026-12-31T23:59:00Z'), '2027-01-01T00:00:00.000Z');
  assert.equal(next('30 9 * * mon-fri', '2026-11-27T10:00:00Z'), '2026-11-30T09:30:00.000Z'); // Fri -> Mon
  assert.equal(next('0 0 1 jan *', '2026-03-01T00:00:00Z'), '2027-01-01T00:00:00.000Z');
  assert.equal(next('0 12 * * 7', '2026-11-23T00:00:00Z'), '2026-11-29T12:00:00.000Z'); // 7 = Sunday
  assert.equal(next('0-10/5 8 * * *', '2026-11-23T08:05:00Z'), '2026-11-23T08:10:00.000Z');
});

test('day-of-month and day-of-week match either (Vixie semantics); Feb 29 waits for a leap year', () => {
  // The 13th, or any Friday: after Mon 23 Nov 2026 comes Fri 27 Nov.
  assert.equal(next('0 0 13 * fri', '2026-11-23T00:00:00Z'), '2026-11-27T00:00:00.000Z');
  assert.equal(next('0 0 29 2 *', '2026-03-01T00:00:00Z'), '2028-02-29T00:00:00.000Z');
});

test('invalid expressions are rejected', () => {
  for (const bad of [
    '',
    '* * * *',
    '60 * * * *',
    '* 24 * * *',
    '* * 0 * *',
    '*/0 * * * *',
    '5-1 * * * *',
    'x * * * *',
    '0 0 31 2 *',
  ]) {
    assert.throws(() => nextRun(parseCron(bad), new Date()), bad);
  }
});
