import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ApiError,
  Params,
  insertSql,
  limitClause,
  orderClause,
  selectList,
  whereClause,
} from '../../src/rest/query.js';
import type { Table } from '../../src/rest/schema.js';
import { redactUrl } from '../../src/server.js';

const col = (name: string, type = 'text') => [name, { name, type, nullable: true, hasDefault: false }] as const;
const posts: Table = {
  schema: 'public',
  name: 'posts',
  kind: 'table',
  primaryKey: ['id'],
  columns: new Map([col('id', 'bigint'), col('title'), col('tags', 'text[]'), col('meta', 'jsonb')]),
};

test('filters become parameterized SQL', () => {
  const p = new Params();
  const sql = whereClause(posts, { title: 'eq.hello', id: 'in.(1,2,3)', or: '(title.ilike.*x*,id.is.null)' }, p);
  assert.equal(sql, ` WHERE "title" = $1 AND "id" = ANY($2) AND ("title"::text ILIKE $3 OR "id" IS NULL)`);
  assert.deepEqual(p.values, ['hello', ['1', '2', '3'], '%x%']);
});

test('values never reach the SQL text', () => {
  const p = new Params();
  const evil = `x'; DROP TABLE posts; --`;
  const sql = whereClause(posts, { title: `eq.${evil}` }, p);
  assert.ok(!sql.includes('DROP'));
  assert.deepEqual(p.values, [evil]);
});

test('unknown columns and operators are rejected', () => {
  assert.throws(() => whereClause(posts, { password: 'eq.x' }, new Params()), ApiError);
  assert.throws(() => whereClause(posts, { title: 'regex.x' }, new Params()), /Unknown operator/);
  assert.throws(() => selectList(posts, 'id,(select 1)'), /Invalid select/);
  assert.throws(() => orderClause(posts, 'title.sideways'), /order modifier/);
});

test('nested logic depth is bounded', () => {
  const deep = '(' + 'and('.repeat(10) + 'id.eq.1' + ')'.repeat(10) + ')';
  assert.throws(() => whereClause(posts, { or: deep }, new Params()), /nested too deeply/);
});

test('limits are clamped', () => {
  assert.equal(limitClause('5000'), ' LIMIT 1000');
  assert.equal(limitClause('10', '20'), ' LIMIT 10 OFFSET 20');
  assert.throws(() => limitClause('-1'));
  assert.throws(() => limitClause('1; DROP'));
});

test('insert handles arrays, json and upsert', () => {
  const p = new Params();
  const sql = insertSql(posts, [{ title: 'a', tags: ['x'], meta: { k: 1 } }], p, { returning: '*', upsert: true });
  assert.match(sql, /ON CONFLICT \("id"\) DO UPDATE SET "title" = EXCLUDED."title"/);
  assert.deepEqual(p.values, ['a', ['x'], '{"k":1}']);
});

test('credentials in URLs are redacted from logs', () => {
  assert.equal(
    redactUrl('/realtime/v1/websocket?apikey=eyJabc&access_token=eyJdef&x=1'),
    '/realtime/v1/websocket?apikey=[REDACTED]&access_token=[REDACTED]&x=1',
  );
  assert.equal(redactUrl('/storage/v1/object/sign/b/f?token=abc'), '/storage/v1/object/sign/b/f?token=[REDACTED]');
});
