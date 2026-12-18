import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { MessageReader, message, parseStartup, startupPacket } from '../../src/pooler/protocol.js';
import { ScramClient, ScramError, ScramServer, parseVerifier } from '../../src/pooler/scram.js';

const hmac = (k: Buffer, d: string) => createHmac('sha256', k).update(d).digest();
const sha = (b: Buffer) => createHash('sha256').update(b).digest();
const xor = (a: Buffer, b: Buffer) => Buffer.from(a.map((v, i) => v ^ b[i]));

/** A verifier as PostgreSQL stores it in pg_authid.rolpassword. */
function verifierFor(password: string) {
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password, salt, 4096, 32, 'sha256');
  const clientKey = hmac(salted, 'Client Key');
  const stored = sha(clientKey).toString('base64');
  const serverKey = hmac(salted, 'Server Key').toString('base64');
  return ['SCRAM-SHA-256', `4096:${salt.toString('base64')}`, `${stored}:${serverKey}`].join('$');
}

/** What a driver does with the password (RFC 5802). */
function login(server: ScramServer, password: string) {
  const cnonce = randomBytes(12).toString('base64');
  const bare = `n=,r=${cnonce}`;
  const first = server.first(`n,,${bare}`);
  const attrs = Object.fromEntries(first.split(',').map((p) => [p[0], p.slice(2)]));
  const salted = pbkdf2Sync(password, Buffer.from(attrs.s, 'base64'), Number(attrs.i), 32, 'sha256');
  const clientKey = hmac(salted, 'Client Key');
  const without = `c=biws,r=${attrs.r}`;
  const auth = `${bare},${first},${without}`;
  const proof = xor(clientKey, hmac(sha(clientKey), auth));
  const out = server.final(`${without},p=${proof.toString('base64')}`);
  assert.equal(out.serverFinal, `v=${hmac(hmac(salted, 'Server Key'), auth).toString('base64')}`);
  return out.clientKey;
}

test('SCRAM: a password verifies against its stored verifier and yields the client key', () => {
  const v = parseVerifier(verifierFor('s3cret-pass'))!;
  assert.ok(v);
  assert.equal(login(new ScramServer(v), 's3cret-pass').length, 32);
  assert.throws(() => login(new ScramServer(v), 'wrong'), ScramError);
});

test('SCRAM: the client key logs in again without the password', () => {
  const v = parseVerifier(verifierFor('another-pass'))!;
  const key = login(new ScramServer(v), 'another-pass');
  const server = new ScramServer(v);
  const client = new ScramClient(key, v);
  const out = server.final(client.final(server.first(client.first())));
  client.verify(out.serverFinal);
  assert.throws(() => client.verify('v=AAAA'), ScramError);
  // Another salt means the password changed since the key was derived.
  const changed = parseVerifier(verifierFor('another-pass'))!;
  const c2 = new ScramClient(key, v);
  const s2 = new ScramServer(changed);
  assert.throws(() => c2.final(s2.first(c2.first())), ScramError);
});

test('SCRAM: md5 and empty passwords have no verifier; channel binding is refused', () => {
  assert.equal(parseVerifier('md5' + 'a'.repeat(32)), null);
  assert.equal(parseVerifier(null), null);
  const s = new ScramServer(parseVerifier(verifierFor('p'))!);
  assert.throws(() => s.first('p=tls-server-end-point,,n=,r=abc'), ScramError);
});

test('protocol: startup packets and framed messages round-trip', () => {
  const pkt = startupPacket(
    new Map([
      ['user', 'app'],
      ['database', 'db'],
      ['application_name', 'x'],
    ]),
  );
  const r = new MessageReader();
  r.push(Buffer.concat([pkt, message('Q', Buffer.from('select 1\0')), message('S').subarray(0, 3)]));
  const p = parseStartup(r.startup()!);
  assert.equal(p.params.get('user'), 'app');
  assert.equal(p.params.get('application_name'), 'x');
  const q = r.next()!;
  assert.equal(q.type, 'Q');
  assert.equal(q.body.toString(), 'select 1\0');
  assert.equal(r.next(), null);
  r.push(message('S').subarray(3));
  assert.equal(r.next()!.type, 'S');
});
