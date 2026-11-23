import { test } from 'node:test';
import assert from 'node:assert/strict';
import { base32Decode, base32Encode, SecretBox, totp, verifyTotp } from '../../src/auth/mfa.js';

const RFC_SECRET = Buffer.from('12345678901234567890');

test('TOTP matches the RFC 6238 SHA-1 test vectors (last 6 digits)', () => {
  const vectors: [number, string][] = [
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
    [20000000000, '353130'],
  ];
  for (const [t, code] of vectors) assert.equal(totp(RFC_SECRET, Math.floor(t / 30)), code, `t=${t}`);
});

test('verification accepts ±1 step of clock drift and nothing else', () => {
  const now = 1111111109 * 1000;
  assert.equal(verifyTotp(RFC_SECRET, '081804', now), 37037036);
  assert.equal(verifyTotp(RFC_SECRET, '081804', now + 30_000), 37037036);
  assert.equal(verifyTotp(RFC_SECRET, '081804', now + 90_000), null);
  assert.equal(verifyTotp(RFC_SECRET, '12345', now), null);
  assert.equal(verifyTotp(RFC_SECRET, 'abcdef', now), null);
});

test('base32 round-trips (authenticator app secret format)', () => {
  assert.equal(base32Encode(RFC_SECRET), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.deepEqual(base32Decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'), RFC_SECRET);
});

test('secrets are encrypted with authenticated encryption', () => {
  const box = new SecretBox('x'.repeat(40));
  const sealed = box.seal(RFC_SECRET);
  assert.ok(!sealed.includes(RFC_SECRET.toString('base64')));
  assert.deepEqual(box.open(sealed), RFC_SECRET);
  const tampered = Buffer.from(sealed, 'base64');
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => box.open(tampered.toString('base64')));
  assert.throws(() => new SecretBox('y'.repeat(40)).open(sealed));
});
