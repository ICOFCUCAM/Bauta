import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fingerprint, frames, normaliseMessage, scrub } from '../../src/observability/errors.js';

// M3.2: errors are grouped by their cause (type and where they were thrown), not their wording.
function thrower(id: number): Error {
  try {
    const order = id % 2 ? undefined : { lines: undefined as unknown as unknown[] };
    // Two different ids, two different messages, one cause.
    throw new TypeError(`Order ${id} could not be read: ${JSON.stringify(order)}`);
  } catch (e) {
    return e as Error;
  }
}
function other(): Error {
  return new TypeError('Order 1 could not be read: undefined');
}

test('two errors with one cause form one group; another cause is another group', () => {
  const a = thrower(41);
  const b = thrower(1288);
  assert.notEqual(a.message, b.message);
  const fa = fingerprint({ source: 'server', message: `${a.name}: ${a.message}`, stack: a.stack });
  const fb = fingerprint({ source: 'server', message: `${b.name}: ${b.message}`, stack: b.stack });
  assert.equal(fa, fb);
  assert.match(fa, /^[0-9a-f]{32}$/);
  // Same type and same message, thrown somewhere else: a different group.
  const c = other();
  assert.notEqual(fingerprint({ source: 'server', message: `${c.name}: ${c.message}`, stack: c.stack }), fa);
});

test('line and column numbers, query strings and install paths do not split a group', () => {
  const s1 = `TypeError: x\n    at handler (file:///var/lib/bauta/functions/code/orders.ts?v=1:10:5)\n    at async serve (ext:deno_http/00_serve.ts:1:1)`;
  const s2 = `TypeError: y\n    at handler (file:///srv/other/functions/code/orders.ts?v=2:12:9)\n    at async serve (ext:deno_http/00_serve.ts:9:9)`;
  assert.deepEqual(frames(s1), frames(s2));
  assert.deepEqual(frames(s1), ['at handler (functions/code/orders.ts)']);
  assert.equal(
    fingerprint({ source: 'function', service: 'orders', message: 'TypeError: x', stack: s1 }),
    fingerprint({ source: 'function', service: 'orders', message: 'TypeError: y', stack: s2 }),
  );
  // The same code in another function is another group.
  assert.notEqual(
    fingerprint({ source: 'function', service: 'orders', message: 'TypeError: x', stack: s1 }),
    fingerprint({ source: 'function', service: 'billing', message: 'TypeError: x', stack: s1 }),
  );
});

test('without a stack, ids, numbers and quoted values are taken out of the message', () => {
  assert.equal(
    normaliseMessage('Error: user 7f0c1e2a-1b2c-4d5e-8f90-123456789abc has 12 items in "cart-9"'),
    normaliseMessage('Error: user 00000000-0000-4000-8000-000000000000 has 3 items in "cart-17"'),
  );
  assert.equal(
    fingerprint({ source: 'function', service: 'f', message: 'Error: timeout after 5000 ms' }),
    fingerprint({ source: 'function', service: 'f', message: 'Error: timeout after 30000 ms' }),
  );
  assert.notEqual(
    fingerprint({ source: 'function', service: 'f', message: 'Error: timeout after 5000 ms' }),
    fingerprint({ source: 'function', service: 'f', message: 'RangeError: timeout after 5000 ms' }),
  );
});

test('credentials are scrubbed from messages and stacks', () => {
  const out = scrub(
    'Error: fetch https://api.x/y?apikey=abc123&ok=1 failed with Authorization: Bearer abcdefghijklmnop; ' +
      'postgres://bauta:hunter2@db:5432/x; token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlc2ln; {"password":"p@ss"} sb_secret_ABCDEFGHIJKLMNOP',
  );
  for (const leaked of ['abc123', 'abcdefghijklmnop', 'hunter2', 'eyJhbGciOiJIUzI1NiJ9', 'p@ss', 'ABCDEFGHIJKLMNOP'])
    assert.ok(!out.includes(leaked), `${leaked} in ${out}`);
  assert.match(out, /ok=1/);
});
