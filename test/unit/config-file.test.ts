import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { printPlan, readProjectFile, redact, resolveEnv } from '../../src/cli/config.js';

test('config file: ${env:NAME} comes from the environment, unknown sections are refused', async () => {
  assert.deepEqual(resolveEnv({ a: ['x-${env:T}-y'], b: 3 }, { T: 'v' }), { a: ['x-v-y'], b: 3 });
  assert.throws(
    () => resolveEnv({ webhooks: { h: { url: '${env:MISSING}' } } }, {}),
    /webhooks\.h\.url uses \$\{env:MISSING\}/,
  );
  const dir = await mkdtemp(join(tmpdir(), 'bauta-cfg-'));
  const p = join(dir, 'c.json');
  await writeFile(p, JSON.stringify({ tables: {} }));
  await assert.rejects(readProjectFile(p, {}), /unknown section "tables"/);
  await writeFile(p, '{ nope');
  await assert.rejects(readProjectFile(p, {}), /not valid JSON/);
  await assert.rejects(readProjectFile(join(dir, 'missing.json'), {}), /No .*missing\.json/);
});

test('config plan output: one line per change, then a count', () => {
  const lines: string[] = [];
  printPlan({ out: (s) => lines.push(s), err: () => {} }, [
    { op: 'create', kind: 'bucket', name: 'avatars', changes: { public: [null, true] }, steps: [] },
    { op: 'delete', kind: 'cron', name: 'old', changes: {}, steps: [] },
  ]);
  const text = lines.join('\n').replace(/\x1b\[\d+m/g, '');
  assert.match(text, /\+ bucket avatars \(create\)\n {4}public: \(none\) → true/);
  assert.match(text, /- cron old \(delete\)/);
  assert.match(text, /1 to create, 0 to change, 0 to replace, 1 to delete\./);
});

test('config plan output hides the login and query of URLs', () => {
  assert.equal(redact('https://hooks.example.com/x?token=abc'), 'https://hooks.example.com/x?…');
  assert.equal(redact('https://user:pw@hooks.example.com/x'), 'https://…@hooks.example.com/x');
  assert.equal(redact('https://hooks.example.com/x'), 'https://hooks.example.com/x');
  assert.deepEqual(redact({ url: 'https://a.example/?k=1', n: 2 }), { url: 'https://a.example/?…', n: 2 });
});
