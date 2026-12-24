import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;

before(async () => {
  s = await freshServer('bauta_test_typegen');
  await s.ctx.db.query(`
    CREATE TYPE public.mood AS ENUM ('happy', 'sad');
    CREATE TABLE public.people (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name text NOT NULL,
      nickname text,
      mood public.mood NOT NULL DEFAULT 'happy',
      tags text[] NOT NULL DEFAULT '{}',
      profile jsonb,
      score numeric(10,2),
      active boolean NOT NULL DEFAULT true,
      born date,
      "weird name" int
    );
    CREATE VIEW public.happy_people AS SELECT id, name FROM public.people WHERE mood = 'happy';
    CREATE FUNCTION public.people_named(q text) RETURNS SETOF public.people LANGUAGE sql AS 'SELECT * FROM public.people WHERE name = q';
    CREATE FUNCTION public.add(a int, b int) RETURNS int LANGUAGE sql AS 'SELECT a + b';
  `);
  await s.ctx.schema.load();
});

after(async () => {
  await s.close();
});

test('generated types match the schema and compile, rejecting wrong usage', async () => {
  const r = await s.app.inject({
    url: '/rest/v1/_types',
    remoteAddress: newIp(),
    headers: { apikey: await s.ctx.jwt.serviceKey },
  });
  assert.equal(r.statusCode, 200);
  const types = r.body;
  assert.match(types, /mood: "happy" \| "sad";/);
  assert.match(types, /nickname: string \| null;/);
  assert.match(types, /nickname\?: string \| null;/); // optional on insert
  assert.match(types, /name: string;/);
  assert.match(types, /tags: string\[\];/);
  assert.match(types, /profile: Json \| null;/);
  assert.match(types, /"weird name": number \| null;/);
  assert.match(types, /happy_people: \{\n\s+Row: \{/);
  assert.match(
    types,
    /people_named: \{\n\s+Args: \{ q: string \};\n\s+Returns: Database\['public'\]\['Tables'\]\['people'\]\['Row'\]\[\];/,
  );

  const dir = mkdtempSync(path.join(tmpdir(), 'bauta-types-'));
  writeFileSync(path.join(dir, 'database.types.ts'), types);
  writeFileSync(
    path.join(dir, 'usage.ts'),
    `import type { Tables, TablesInsert, Database } from './database.types';
const p: Tables<'people'> = { id: 1, name: 'A', nickname: null, mood: 'sad', tags: [], profile: { a: [1] }, score: 1.5, active: true, born: null, 'weird name': null };
const i: TablesInsert<'people'> = { name: 'B' };
const sum: Database['public']['Functions']['add']['Returns'] = 3;
// @ts-expect-error mood must be one of the enum labels
const bad: Tables<'people'>['mood'] = 'angry';
// @ts-expect-error name is required on insert
const missing: TablesInsert<'people'> = { nickname: 'x' };
export { p, i, sum, bad, missing };
`,
  );
  const tsc = path.resolve('node_modules/.bin/tsc');
  try {
    execFileSync(
      tsc,
      [
        '--noEmit',
        '--strict',
        '--skipLibCheck',
        '--target',
        'es2022',
        '--moduleResolution',
        'node',
        path.join(dir, 'usage.ts'),
      ],
      {
        stdio: 'pipe',
      },
    );
  } catch (e) {
    assert.fail(`generated types failed to compile:\n${(e as { stdout: Buffer }).stdout.toString()}`);
  }
});

// M5.4: the other languages, compared with checked-in golden files (UPDATE_GOLDEN=1 rewrites them;
// review the diff). The client CI jobs compile each golden file with that language's toolchain.
const GOLDEN = path.resolve(import.meta.dirname, '../golden/types');
const EXT = { python: 'py', dart: 'dart', swift: 'swift', kotlin: 'kt', csharp: 'cs' } as const;
for (const [lang, ext] of Object.entries(EXT))
  test(`${lang} types match the golden file`, async () => {
    const r = await s.app.inject({
      url: `/rest/v1/_types?lang=${lang}`,
      remoteAddress: newIp(),
      headers: { apikey: await s.ctx.jwt.serviceKey },
    });
    assert.equal(r.statusCode, 200, r.body);
    const file = path.join(GOLDEN, `database.${ext}`);
    if (process.env.UPDATE_GOLDEN) {
      mkdirSync(GOLDEN, { recursive: true });
      writeFileSync(file, r.body);
    }
    assert.equal(r.body, readFileSync(file, 'utf8'), `${file} is out of date (UPDATE_GOLDEN=1 rewrites it)`);
  });

test('an unknown language is refused; the default stays TypeScript', async () => {
  const key = await s.ctx.jwt.serviceKey;
  const bad = await s.app.inject({
    url: '/rest/v1/_types?lang=cobol',
    remoteAddress: newIp(),
    headers: { apikey: key },
  });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().message, /python, dart, swift, kotlin, csharp/);
  const ts = await s.app.inject({
    url: '/rest/v1/_types?lang=typescript',
    remoteAddress: newIp(),
    headers: { apikey: key },
  });
  assert.match(ts.body, /export interface Database/);
});

test('the Python types run: a row and an insert type-check at runtime with typing', { skip: !hasPython() }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bauta-pytypes-'));
  writeFileSync(path.join(dir, 'database.py'), readFileSync(path.join(GOLDEN, 'database.py'), 'utf8'));
  writeFileSync(
    path.join(dir, 'use.py'),
    `from typing import get_type_hints
from database import People, PeopleInsert, Mood
row: People = {"id": 1, "name": "Ada", "nickname": None, "mood": "happy", "tags": [], "profile": None,
               "score": 1.5, "active": True, "born": None, "weird name": None}
new: PeopleInsert = {"name": "Bo"}
assert PeopleInsert.__required_keys__ == frozenset({"name"}), PeopleInsert.__required_keys__
assert "weird name" in People.__annotations__
print("ok", sorted(get_type_hints(People)) == sorted(row))
`,
  );
  const out = execFileSync('python3', ['use.py'], { cwd: dir, encoding: 'utf8' });
  assert.equal(out.trim(), 'ok True');
});

function hasPython() {
  try {
    execFileSync('python3', ['-c', 'import sys; assert sys.version_info >= (3, 11)'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
