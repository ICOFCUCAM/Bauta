import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countryCode, maskPhone, normPhone } from '../../src/auth/sms.js';

test('phone numbers are normalized to E.164', () => {
  assert.equal(normPhone('+1 (415) 555-0100'), '+14155550100');
  assert.equal(normPhone('0044 7700 900123'), '+447700900123');
  assert.equal(normPhone('49.30.1234567'), '+49301234567');
  for (const bad of ['', '12', '+0123456789', '+1234567890123456', 'call me', '+1 415 555 01OO', 42, null]) {
    assert.throws(() => normPhone(bad), /phone/i, String(bad));
  }
});

test('country calling codes', () => {
  assert.equal(countryCode('+14155550100'), '1');
  assert.equal(countryCode('+79161234567'), '7');
  assert.equal(countryCode('+447700900123'), '44');
  assert.equal(countryCode('+2348012345678'), '234');
  assert.equal(countryCode('+353851234567'), '353');
  assert.equal(countryCode('+81312345678'), '81');
});

test('numbers are masked in logs', () => {
  assert.equal(maskPhone('+447700900123'), '+44******0123');
});
