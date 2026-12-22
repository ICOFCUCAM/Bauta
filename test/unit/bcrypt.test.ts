import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bcrypt, isBcryptHash, verifyBcrypt } from '../../src/auth/bcrypt.js';
import { needsRehash, verifyPassword } from '../../src/auth/password.js';

// Hashes made by PostgreSQL's pgcrypto, plus the OpenBSD/jBCrypt reference vector for "".
const VECTORS: [string, string][] = [
  ['correct horse', '$2a$10$6TreGJbKsv0lkQJk1nZuc.5dvkX4R5hHcxQdyUW31tyWKB.McuK/q'],
  ['', '$2a$04$eCHV49W5kQ1VQsOFtagZduE/kGe85SDIz7.lApxtElohpubh2FQUq'],
  ['ünïcödé pässwörd', '$2a$06$98s8z0ky1.ko16/RHy/NOOTiZPuC/IykkvqSO.HFclChdN7R.kLtu'],
  ['', '$2a$06$DCq7YPn5Rq63x1Lad4cll.TV4S6ytwfsfvkgY8jIucDrjc8deX1s.'],
  // 82 bytes: only the first 72 count, as in every bcrypt.
  ['a'.repeat(71) + 'b' + 'c'.repeat(10), '$2a$05$UmeIpqfDghTx5.4nUiX4WO6lxo8uBan.Y8wpv1OWwTjhk1MddmGoC'],
];

test('bcrypt matches pgcrypto and the reference vectors', async () => {
  for (const [pw, hash] of VECTORS) {
    assert.equal(await bcrypt(pw, hash), hash, pw);
    assert.equal(await verifyBcrypt(pw, hash), true);
    // (Past 72 bytes nothing counts, so a longer password still matches the long vector.)
    if (pw.length < 72) assert.equal(await verifyBcrypt(pw + '!', hash), false);
  }
  assert.equal(await verifyBcrypt('a'.repeat(71) + 'b', VECTORS[4][1]), true);
});

test('verifyPassword accepts imported bcrypt hashes and asks for a rehash', async () => {
  assert.equal(await verifyPassword('correct horse', VECTORS[0][1]), true);
  assert.equal(await verifyPassword('correct horsE', VECTORS[0][1]), false);
  assert.equal(needsRehash(VECTORS[0][1]), true);
  assert.equal(needsRehash('scrypt$32768$8$1$x$y'), false);
  // $2b$ and $2y$ are the same algorithm for passwords under 255 bytes.
  assert.equal(await verifyPassword('correct horse', VECTORS[0][1].replace('$2a$', '$2b$')), true);
  // Malformed hashes and costs nobody uses are refused without running.
  assert.equal(isBcryptHash('$2a$31$6TreGJbKsv0lkQJk1nZuc.5dvkX4R5hHcxQdyUW31tyWKB.McuK/q'), false);
  assert.equal(await verifyPassword('x', '$2a$10$short'), false);
});
