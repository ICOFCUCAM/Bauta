import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { decryptStream, deriveKey, encryptStream, MAGIC } from '../../src/backup/crypto.js';
import { pgEnvFromUrl } from '../../src/backup/service.js';

async function through(data: Buffer, t: NodeJS.ReadWriteStream, chunk = 1000): Promise<Buffer> {
  const parts: Buffer[] = [];
  const src = Readable.from(
    (function* () {
      for (let i = 0; i < data.length; i += chunk) yield data.subarray(i, i + chunk);
    })(),
  );
  await pipeline(src, t, async (s: AsyncIterable<string | Buffer>) => {
    for await (const c of s) parts.push(Buffer.from(c));
  });
  return Buffer.concat(parts);
}

test('encrypt then decrypt returns the original, in any chunking', async () => {
  const key = await deriveKey('a long backup passphrase', randomBytes(16));
  for (const size of [0, 1, 15, 16, 17, 100_000]) {
    const data = randomBytes(size);
    const enc = await through(data, encryptStream(key), 333);
    assert.ok(enc.subarray(0, MAGIC.length).equals(MAGIC));
    assert.equal(enc.length, data.length + MAGIC.length + 12 + 16);
    for (const chunk of [1, 7, 4096])
      assert.ok((await through(enc, decryptStream(key), chunk)).equals(data), `size ${size}`);
  }
});

test('a modified file, a truncated file or the wrong key is refused', async () => {
  const salt = randomBytes(16);
  const key = await deriveKey('a long backup passphrase', salt);
  const enc = await through(Buffer.from('customer records '.repeat(100)), encryptStream(key));
  const flipped = Buffer.from(enc);
  flipped[40] ^= 1;
  await assert.rejects(through(flipped, decryptStream(key)), /failed authentication/);
  await assert.rejects(through(enc.subarray(0, enc.length - 5), decryptStream(key)), /failed authentication/);
  const wrong = await deriveKey('another passphrase!!', salt);
  await assert.rejects(through(enc, decryptStream(wrong)), /failed authentication/);
  await assert.rejects(
    through(Buffer.from('plain text, not encrypted'), decryptStream(key)),
    /not a Stopalava encrypted/,
  );
});

test('restoring into an older server drops only unsupported settings from the script header', async () => {
  const { dropUnsupportedSettings } = await import('../../src/backup/service.js');
  const script = [
    '--',
    '\\restrict abc',
    'SET statement_timeout = 0;',
    'SET transaction_timeout = 0;',
    "SELECT pg_catalog.set_config('search_path', '', false);",
    'CREATE TABLE public.t (v text);',
    'COPY public.t (v) FROM stdin;',
    'SET transaction_timeout = 0;',
    '\\.',
    '',
  ].join('\n');
  const filter = async (major: number) =>
    (await through(Buffer.from(script), dropUnsupportedSettings(major), 7)).toString();
  const old = await filter(16);
  assert.equal(old.split('SET transaction_timeout').length, 2, 'kept in the table data, dropped from the header');
  assert.ok(old.indexOf('SET transaction_timeout') > old.indexOf('COPY public.t'));
  assert.ok(old.includes('SET statement_timeout = 0;') && old.includes('\\restrict abc'));
  assert.equal(await filter(17), script);
});

test('PostgreSQL tools get the TLS settings of the URL, and HOME for libpq defaults', () => {
  const env = pgEnvFromUrl(
    'postgres://app:p%40ss@db.example.com:6543/main?sslmode=verify-full&sslrootcert=/etc/ca.pem&sslcert=/etc/c.pem&sslkey=/etc/k.pem',
    { appName: 'stopalava-backup' },
  );
  assert.equal(env.PGHOST, 'db.example.com');
  assert.equal(env.PGPORT, '6543');
  assert.equal(env.PGPASSWORD, 'p@ss');
  assert.equal(env.PGSSLMODE, 'verify-full');
  assert.equal(env.PGSSLROOTCERT, '/etc/ca.pem');
  assert.equal(env.PGSSLCERT, '/etc/c.pem');
  assert.equal(env.PGSSLKEY, '/etc/k.pem');
  assert.equal(env.HOME, process.env.HOME);
  assert.equal(pgEnvFromUrl('postgres://u@h/d', { appName: 'x' }).PGSSLROOTCERT, undefined);
});
