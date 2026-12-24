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

// M5.5: OpenAPI for the project's own tables, and the rows the API returns match it.
type JSchema = {
  type?: string | string[];
  properties?: Record<string, JSchema>;
  required?: string[];
  items?: JSchema;
  enum?: unknown[];
  $ref?: string;
};
/** Where a value breaks the schema (types, required, enums, items), or [] when it matches. */
function mismatches(v: unknown, sc: JSchema, defs: Record<string, JSchema>, at = '$'): string[] {
  if (sc.$ref) return mismatches(v, defs[sc.$ref.split('/').pop()!], defs, at);
  const types = [sc.type].flat().filter(Boolean) as string[];
  const kind = v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v;
  if (types.length && !types.some((t) => t === kind || (t === 'number' && kind === 'integer')))
    return [`${at}: ${kind} is not ${types.join('|')}`];
  if (sc.enum && !sc.enum.includes(v)) return [`${at}: ${JSON.stringify(v)} is not one of ${sc.enum}`];
  if (Array.isArray(v) && sc.items) return v.flatMap((x, i) => mismatches(x, sc.items!, defs, `${at}[${i}]`));
  if (kind === 'object') {
    const o = v as Record<string, unknown>;
    return [
      ...(sc.required ?? []).filter((k) => !(k in o)).map((k) => `${at}.${k}: missing`),
      ...Object.entries(sc.properties ?? {}).flatMap(([k, p]) =>
        k in o ? mismatches(o[k], p, defs, `${at}.${k}`) : [],
      ),
    ];
  }
  return [];
}

test('OpenAPI for the tables, views and functions; rows returned match it', async () => {
  const key = await s.ctx.jwt.serviceKey;
  const plain = await s.app.inject({ url: '/rest/v1/', remoteAddress: newIp(), headers: { apikey: key } });
  assert.ok(Array.isArray(plain.json().tables), 'without the Accept header the listing is unchanged');

  const r = await s.app.inject({
    url: '/rest/v1/',
    remoteAddress: newIp(),
    headers: { apikey: key, accept: 'application/openapi+json' },
  });
  assert.equal(r.statusCode, 200);
  assert.match(r.headers['content-type'] as string, /^application\/openapi\+json/);
  const spec = r.json();
  assert.equal(spec.openapi, '3.1.0');
  assert.deepEqual(Object.keys(spec.paths).sort(), ['/happy_people', '/people', '/rpc/add', '/rpc/people_named']);
  assert.deepEqual(Object.keys(spec.paths['/people']).sort(), ['delete', 'get', 'patch', 'post']);
  assert.deepEqual(Object.keys(spec.paths['/happy_people']), ['get'], 'a view is read-only');
  const people = spec.components.schemas.people;
  assert.deepEqual(people.properties.mood, { type: 'string', enum: ['happy', 'sad'] });
  assert.deepEqual(people.properties.nickname, { type: ['string', 'null'] });
  assert.deepEqual(people.properties.tags, { type: 'array', items: { type: 'string' } });
  assert.deepEqual(people.properties.born, { type: ['string', 'null'], format: 'date' });
  const insert = spec.paths['/people'].post.requestBody.content['application/json'].schema.oneOf[0];
  assert.deepEqual(insert.required, ['name'], 'columns with defaults or that take null may be left out');
  assert.deepEqual(spec.paths['/rpc/add'].post.requestBody.content['application/json'].schema.required, ['a', 'b']);
  for (const m of JSON.stringify(spec).match(/"#\/components\/schemas\/[^"]+"/g) ?? [])
    assert.ok(spec.components.schemas[m.slice(22, -1)], m);

  // Rows the API returns match the documented row schema.
  await s.ctx.db.query(
    `INSERT INTO public.people (name, nickname, mood, tags, profile, score, born, "weird name")
     VALUES ('Ada', null, 'sad', '{a,b}', '{"x": [1]}', 12.5, '1815-12-10', 7), ('Bo', 'B', 'happy', '{}', null, null, null, null)`,
  );
  const rows = await s.app.inject({
    url: '/rest/v1/people?select=*',
    remoteAddress: newIp(),
    headers: { apikey: key },
  });
  assert.equal(rows.statusCode, 200);
  const schema = spec.paths['/people'].get.responses['200'].content['application/json'].schema;
  assert.deepEqual(mismatches(rows.json(), schema, spec.components.schemas), []);
  assert.equal(rows.json().length, 2);
  const view = await s.app.inject({ url: '/rest/v1/happy_people', remoteAddress: newIp(), headers: { apikey: key } });
  assert.deepEqual(
    mismatches(
      view.json(),
      spec.paths['/happy_people'].get.responses['200'].content['application/json'].schema,
      spec.components.schemas,
    ),
    [],
  );
  const sum = await s.app.inject({
    method: 'POST',
    url: '/rest/v1/rpc/add',
    remoteAddress: newIp(),
    headers: { apikey: key },
    payload: { a: 2, b: 3 },
  });
  assert.deepEqual(
    mismatches(sum.json(), spec.paths['/rpc/add'].post.responses['200'].content['application/json'].schema, {}),
    [],
  );
  // A broken row would be caught: the checker is not a no-op.
  assert.notDeepEqual(mismatches([{ id: 'one' }], schema, spec.components.schemas), []);
});
