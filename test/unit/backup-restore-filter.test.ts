import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { dropInheritedDrops } from '../../src/backup/service.js';

async function through(input: string[], skip: string[]) {
  let out = '';
  for await (const c of Readable.from(input.map((x) => Buffer.from(x))).pipe(dropInheritedDrops(new Set(skip))))
    out += c.toString();
  return out;
}

test('dropInheritedDrops leaves out exactly the listed statements, across chunk boundaries', async () => {
  const skip = 'ALTER TABLE IF EXISTS ONLY public.events_2026 DROP CONSTRAINT IF EXISTS events_2026_pkey;';
  const sql = [
    'DROP INDEX IF EXISTS public.events_id;\n',
    `${skip}\n`,
    'ALTER TABLE IF EXISTS ONLY public.events DROP CONSTRAINT IF EXISTS events_pkey;\n',
    'COPY public.events (at, id) FROM stdin;\n2026-06-01\t1\n\\.\n',
  ].join('');
  // Split mid-line, at odd places.
  const chunks = [sql.slice(0, 17), sql.slice(17, 61), sql.slice(61, 150), sql.slice(150)];
  const out = await through(chunks, [skip]);
  assert.equal(out, sql.replace(`${skip}\n`, ''));
  // Nothing to skip: unchanged.
  assert.equal(await through(chunks, []), sql);
  // A final line without a newline is still filtered.
  assert.equal(await through(['a;\n', skip], [skip]), 'a;\n');
});
