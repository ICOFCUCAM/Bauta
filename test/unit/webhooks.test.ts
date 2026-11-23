import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { guardedLookup, isBlockedAddress, signPayload, validateWebhookUrl } from '../../src/webhooks/index.js';

test('internal, metadata and tricky address forms are blocked', () => {
  for (const a of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1', // IPv4-mapped in hex
    '64:ff9b::a00:1', // NAT64 to 10.0.0.1
    'not-an-ip',
  ]) {
    assert.equal(isBlockedAddress(a), true, a);
  }
  // Public addresses, including IPv4-mapped forms of public IPv4, must stay reachable.
  for (const a of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111', '::ffff:1.1.1.1', '::ffff:101:101']) {
    assert.equal(isBlockedAddress(a), false, a);
  }
});

test('URL validation rejects internal targets in every notation', () => {
  for (const u of [
    'http://127.0.0.1/hook',
    'http://localhost:3000/',
    'http://api.localhost/',
    'http://2130706433/', // decimal 127.0.0.1
    'http://0x7f000001/', // hex 127.0.0.1
    'http://[::ffff:127.0.0.1]/',
    'http://169.254.169.254/latest/meta-data/',
    'http://user:pass@example.com/',
    'ftp://example.com/',
    'not a url',
  ]) {
    assert.throws(() => validateWebhookUrl(u, false, false), u);
  }
  assert.ok(validateWebhookUrl('https://hooks.example.com/x', false, true));
  assert.throws(() => validateWebhookUrl('http://hooks.example.com/x', false, true), /https/); // production
  assert.ok(validateWebhookUrl('http://127.0.0.1:9/x', true, false)); // explicitly allowed
});

test('the connection-time DNS check blocks names that resolve to private addresses', async () => {
  const resolve = (allow: boolean) =>
    new Promise<string>((ok, fail) =>
      guardedLookup(allow)('localhost', {}, (err, address) => (err ? fail(err) : ok(String(address)))),
    );
  await assert.rejects(resolve(false), /blocked: localhost resolves to private address/);
  assert.match(await resolve(true), /^(127\.0\.0\.1|::1)$/);
});

test('signatures are HMAC-SHA256 over "<timestamp>.<body>"', () => {
  const sig = signPayload('secret', 1700000000, '{"a":1}');
  assert.equal(sig, createHmac('sha256', 'secret').update('1700000000.{"a":1}').digest('hex'));
});
