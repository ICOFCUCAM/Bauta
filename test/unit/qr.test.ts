import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { qrDataUrl, qrMatrix, qrSvg } from '../../src/auth/qr.js';

const OTPAUTH =
  'otpauth://totp/Bauta%20Studio:someone%40example.com?secret=CTE4UB4Z6DBMOXFPKCC2YQPKUJBGCAM6&issuer=Bauta+Studio&algorithm=SHA1&digits=6&period=30';

const bitsOf = (m: boolean[][]) => m.map((r) => r.map((c) => (c ? '1' : '0')).join('')).join('\n');
const fingerprint = (m: boolean[][]) => createHash('sha256').update(bitsOf(m)).digest('hex').slice(0, 16);

/** The 15 format bits, read from both copies the way a scanner reads them. */
function formatBits(m: boolean[][]): [number, number] {
  const s = m.length;
  const at = (x: number, y: number) => (m[y][x] ? 1 : 0);
  let a = 0;
  let b = 0;
  const first: [number, number][] = [];
  for (let i = 0; i <= 5; i++) first.push([8, i]);
  first.push([8, 7], [8, 8], [7, 8]);
  for (let i = 9; i < 15; i++) first.push([14 - i, 8]);
  const second: [number, number][] = [];
  for (let i = 0; i < 8; i++) second.push([s - 1 - i, 8]);
  for (let i = 8; i < 15; i++) second.push([8, s - 15 + i]);
  first.forEach(([x, y], i) => (a |= at(x, y) << i));
  second.forEach(([x, y], i) => (b |= at(x, y) << i));
  return [a, b];
}

test('the size grows with the text, one version at a time', () => {
  assert.equal(qrMatrix('A').length, 21); // version 1
  assert.equal(qrMatrix('x'.repeat(14)).length, 21); // the most version 1-M holds
  assert.equal(qrMatrix('x'.repeat(15)).length, 25); // version 2
  assert.equal(qrMatrix(OTPAUTH).length, 49); // a TOTP link: version 8
  assert.equal(qrMatrix('x'.repeat(2331)).length, 177); // version 40, full
  assert.throws(() => qrMatrix('x'.repeat(2332)), /Too long/);
});

test('finder patterns sit in three corners', () => {
  const m = qrMatrix(OTPAUTH);
  const s = m.length;
  const finder = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111'];
  for (const [x0, y0] of [
    [0, 0],
    [s - 7, 0],
    [0, s - 7],
  ])
    for (let y = 0; y < 7; y++)
      assert.equal(
        m[y0 + y]
          .slice(x0, x0 + 7)
          .map((c) => (c ? '1' : '0'))
          .join(''),
        finder[y],
      );
  assert.equal(m[s - 8][8], true, 'the dark module');
});

test('both copies of the format information agree and say level M with the forced mask', () => {
  for (let mask = 0; mask < 8; mask++) {
    const [a, b] = formatBits(qrMatrix('hello', mask));
    assert.equal(a, b);
    const data = (a ^ 0x5412) >>> 10;
    assert.equal(data >>> 3, 0, 'level M');
    assert.equal(data & 7, mask);
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    assert.equal(((data << 10) | rem) ^ 0x5412, a, 'BCH check bits');
  }
});

test('output is stable (these were checked with an independent decoder)', () => {
  // Checked with zxing-cpp when written: versions from 1 to 40 (including 7+ with version
  // information and the multi-block ones), and each of the eight masks.
  assert.equal(fingerprint(qrMatrix(OTPAUTH)), fingerprint(qrMatrix(OTPAUTH)));
  assert.equal(fingerprint(qrMatrix('hello')), '683921f56b2988dd');
  assert.equal(fingerprint(qrMatrix(OTPAUTH)), '0122daf0c29ff12f');
});

test('the SVG has a quiet zone and works in an <img src> as a data: URL', () => {
  const svg = qrSvg('hello');
  assert.match(svg, /viewBox="0 0 29 29"/); // 21 modules + 4 on each side
  const url = qrDataUrl(OTPAUTH);
  assert.ok(url.startsWith('data:image/svg+xml;utf-8,<svg '));
  assert.ok(!/[#%]/.test(url), 'nothing a URL would cut off or misread');
});
