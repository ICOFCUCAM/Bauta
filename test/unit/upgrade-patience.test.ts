import assert from 'node:assert/strict';
import test from 'node:test';
import { patientApi, type Api } from '../../src/ops/upgrade.js';

test('the upgrade waits out "429 Too many requests" from its server, and gives up on other errors', async () => {
  let calls = 0;
  const waits: number[] = [];
  const flaky: Api = {
    ready: async () => null,
    request: async <T>() => {
      calls++;
      if (calls < 4) throw new Error('GET /admin/v1/backups/x: 429 {"error":"rate_limited"}');
      return { ok: true } as T;
    },
  };
  const api = patientApi(flaky, async (ms) => void waits.push(ms));
  assert.deepEqual(await api.request('GET', '/admin/v1/backups/x'), { ok: true });
  assert.equal(calls, 4);
  assert.deepEqual(waits, [250, 500, 1000]);

  const broken: Api = {
    ready: async () => null,
    request: async () => {
      throw new Error('GET /admin/v1/backups/x: 500 {"error":"internal_error"}');
    },
  };
  await assert.rejects(patientApi(broken, async () => {}).request('GET', '/x'), /500/);

  const always429: Api = {
    ready: async () => null,
    request: async () => {
      throw new Error('GET /x: 429 {}');
    },
  };
  await assert.rejects(patientApi(always429, async () => {}).request('GET', '/x'), /429/);
});
