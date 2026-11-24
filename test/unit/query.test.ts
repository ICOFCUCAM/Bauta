import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, Params, insertSql, limitClause, orderClause, whereClause } from '../../src/rest/query.js';
import type { Table } from '../../src/rest/schema.js';
import { redactUrl } from '../../src/server.js';
import { parseSelect } from '../../src/rest/embed.js';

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
    '/realtime/v1/websocket?apikey=[redacted]&access_token=[redacted]&x=1',
  );
  assert.equal(redactUrl('/storage/v1/object/sign/b/f?token=abc'), '/storage/v1/object/sign/b/f?token=[redacted]');
  // S3 presigned URLs and OAuth codes were missing from the request log's list.
  assert.equal(
    redactUrl('/storage/v1/s3/b/k?X-Amz-Credential=AK%2F1&X-Amz-Signature=abc123&code=xyz'),
    '/storage/v1/s3/b/k?X-Amz-Credential=[redacted]&X-Amz-Signature=[redacted]&code=[redacted]',
  );
});

test('the support bundle redacts every key-like setting, including the vault key', async () => {
  const { sanitize } = await import('../../src/observability/bundle.js');
  const out = sanitize({ vaultKey: 'VAULTKEY-PLAINTEXT', jwtSecret: 's', keyId: 'kid-1', port: 8000 }) as Record<
    string,
    unknown
  >;
  assert.equal(out.vaultKey, '[redacted]');
  assert.equal(out.jwtSecret, '[redacted]');
  assert.equal(out.keyId, 'kid-1');
  assert.equal(out.port, 8000);
});

test('select trees parse columns, aliases, casts, JSON paths and nested embeds', () => {
  assert.deepEqual(
    parseSelect('id,name:title,meta->>prio::int,author:users!author_id!inner(name),comments(*,user(email))'),
    [
      { kind: 'column', spec: 'id', alias: undefined, cast: undefined },
      { kind: 'column', spec: 'title', alias: 'name', cast: undefined },
      { kind: 'column', spec: 'meta->>prio', alias: undefined, cast: 'int' },
      {
        kind: 'embed',
        alias: 'author',
        relation: 'users',
        hint: 'author_id',
        inner: true,
        children: [{ kind: 'column', spec: 'name', alias: undefined, cast: undefined }],
      },
      {
        kind: 'embed',
        alias: undefined,
        relation: 'comments',
        hint: undefined,
        inner: false,
        children: [
          { kind: 'star' },
          {
            kind: 'embed',
            alias: undefined,
            relation: 'user',
            hint: undefined,
            inner: false,
            children: [{ kind: 'column', spec: 'email', alias: undefined, cast: undefined }],
          },
        ],
      },
    ],
  );
});

test('select parsing rejects injection attempts and unsafe casts', () => {
  for (const bad of ['id,(select 1)', 'id;drop', "meta->>'x'", 'id::text;', 'a(b(c(d(e(f)))))', 'x::regclass']) {
    assert.throws(() => parseSelect(bad), ApiError, bad);
  }
});

test('JSON paths become safe SQL', () => {
  const p = new Params();
  assert.equal(
    whereClause(posts, { 'meta->>prio': 'eq.1', 'meta->tags->0': 'is.null' }, p),
    ` WHERE "meta"->>'prio' = $1 AND "meta"->'tags'->0 IS NULL`,
  );
  assert.throws(() => whereClause(posts, { "meta->>'x'": 'eq.1' }, new Params()), ApiError);
  assert.throws(() => insertSql(posts, [{ 'meta->>x': 1 }], new Params(), {}), ApiError);
});
