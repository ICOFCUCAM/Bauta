import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SchemaCache, Table } from '../../src/rest/schema.js';
import { generateTypesFor } from '../../src/rest/typegen-langs.js';

// Names from the schema must never become code in the generated file (M5.4).
const HOSTILE = ['${process.exit()}', '"; drop', 'a\\b', 'in', 'x\u2028y', 'tab\there', 'smile😀', '$x'];

function table(name: string, cols: string[]): Table {
  return {
    schema: 'public',
    name,
    kind: 'table',
    primaryKey: [],
    columns: new Map(cols.map((c) => [c, { name: c, type: 'text', nullable: false, hasDefault: false }])),
  };
}

const schema = {
  tables: new Map([
    ['a_b', table('a_b', HOSTILE)],
    ['AB', table('AB', ['Id', 'id'])],
  ]),
  enums: new Map([['tone', ['$x', '"q"', 'a b', 'a-b', 'é']]]),
  functions: new Map(),
} as unknown as SchemaCache;

test('Dart and Kotlin: every $ in the output is escaped', () => {
  for (const lang of ['dart', 'kotlin'] as const) {
    const out = generateTypesFor(lang, schema);
    assert.doesNotMatch(out, /(^|[^\\])\$/m, lang);
    assert.match(out, /"\\\$\{process\.exit\(\)\}"/, lang);
  }
});

test('control and non-ASCII characters are escaped in each language', () => {
  assert.match(generateTypesFor('swift', schema), /"x\\u\{2028\}y"/);
  assert.match(generateTypesFor('swift', schema), /"smile\\u\{1f600\}"/);
  assert.match(generateTypesFor('csharp', schema), /"smile\\ud83d\\ude00"/);
  assert.match(generateTypesFor('python', schema), /"smile\\U0001f600"/);
  for (const lang of ['python', 'dart', 'swift', 'kotlin', 'csharp'] as const)
    assert.doesNotMatch(generateTypesFor(lang, schema), /[\u2028\u2029\u{1f600}\t]/u, lang);
});

test('names that collide after conversion are made unique', () => {
  const cs = generateTypesFor('csharp', schema);
  // a_b and AB are both "AB"; the second becomes AB2 (and its insert type ABInsert2).
  for (const t of ['AB', 'ABInsert', 'AB2', 'ABInsert2']) assert.match(cs, new RegExp(`public sealed record ${t}\\n`));
  assert.match(cs, /public required string Id \{ get; init; \}/);
  assert.match(cs, /public required string Id2 \{ get; init; \}/);
  assert.match(cs, /"a b" => Tone\.AB,\n\s+"a-b" => Tone\.AB2,/);
  const kt = generateTypesFor('kotlin', schema);
  assert.match(kt, /@SerialName\("a b"\) AB,\n\s+@SerialName\("a-b"\) AB2,/);
  assert.match(kt, /@SerialName\("in"\) val `in`: String,/);
});

test('the Python output runs and keeps every key exactly', { skip: !hasPython() }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bauta-pyhostile-'));
  writeFileSync(path.join(dir, 'database.py'), generateTypesFor('python', schema));
  const code = [
    'import json, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import database',
    'print(json.dumps([list(database.AB.__annotations__), list(database.AB2.__annotations__), list(database.Tone.__args__)]))',
  ].join('\n');
  const [ab, ab2, tone] = JSON.parse(execFileSync('python3', ['-I', '-c', code, dir], { encoding: 'utf8' }));
  assert.deepEqual(ab, HOSTILE);
  assert.deepEqual(ab2, ['Id', 'id']);
  assert.deepEqual(tone, ['$x', '"q"', 'a b', 'a-b', 'é']);
});

function hasPython() {
  try {
    execFileSync('python3', ['-c', 'import sys; assert sys.version_info >= (3, 11)'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
