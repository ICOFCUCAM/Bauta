import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { readTar, tarStream, type TarEntry } from '../../src/backup/tar.js';

const collect = async (r: Readable) => {
  const parts: Buffer[] = [];
  for await (const c of r) parts.push(c as Buffer);
  return Buffer.concat(parts);
};

const bucket = 'a-bucket-with-a-fairly-long-name-to-push-past-one-hundred-bytes-xx';
const files: Record<string, Buffer> = {
  [`./${bucket}/8b0e6a7e-6d43-4a2e-9a77-3c8c2a1a9f01`]: Buffer.from('hello'),
  './docs/00000000-0000-0000-0000-000000000000': Buffer.alloc(0),
  './docs/11111111-1111-1111-1111-111111111111': Buffer.from('x'.repeat(513)),
};

async function* entries(): AsyncGenerator<TarEntry> {
  for (const [name, data] of Object.entries(files)) {
    yield { name, size: data.length, body: async () => Readable.from([data.subarray(0, 3), data.subarray(3)]) };
  }
}

test('our archives are standard: the tar command lists and extracts them', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tar-'));
  const archive = path.join(dir, 'a.tar');
  writeFileSync(archive, await collect(tarStream(entries())));
  const listing = execFileSync('tar', ['-tf', archive]).toString().trim().split('\n');
  assert.deepEqual(listing.sort(), Object.keys(files).sort());
  const out = path.join(dir, 'out');
  mkdirSync(out);
  execFileSync('tar', ['-xf', archive, '-C', out]);
  for (const [name, data] of Object.entries(files)) assert.ok(readFileSync(path.join(out, name)).equals(data), name);
});

test('archives made by the tar command are read back, files only', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tar-'));
  const src = path.join(dir, 'src');
  for (const [name, data] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(src, name)), { recursive: true });
    writeFileSync(path.join(src, name), data);
  }
  const archive = execFileSync('tar', ['-C', src, '-cf', '-', '.']);
  const got: Record<string, Buffer> = {};
  const n = await readTar(Readable.from([archive.subarray(0, 700), archive.subarray(700)]), async (name, data) => {
    got[`./${name}`] = data;
  });
  assert.equal(n, 3);
  for (const [name, data] of Object.entries(files)) assert.ok(got[name]?.equals(data), name);
});

test('a file that changes size while archived is an error, not a corrupt archive', async () => {
  async function* bad(): AsyncGenerator<TarEntry> {
    yield { name: './b/x', size: 10, body: async () => Buffer.from('short') };
  }
  await assert.rejects(collect(tarStream(bad())), /changed while being archived/);
});
