import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/** The GraphQL API (design 10): pg_graphql-shaped queries and mutations under RLS. */
const DB = 'bauta_test_graphql';
let s: Server;
let anon: string;
let service: string;
let ada: string;
const ADA = '00000000-0000-0000-0000-00000000000a';
const BOB = '00000000-0000-0000-0000-00000000000b';

before(async () => {
  s = await freshServer(DB);
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
  ada = await s.ctx.jwt.signClaims({ sub: ADA, role: 'authenticated' });
  await s.ctx.db.query(`
    CREATE TYPE public.post_state AS ENUM ('draft', 'published');
    CREATE TABLE public.authors (id uuid PRIMARY KEY, name text NOT NULL, born date);
    CREATE TABLE public.posts (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      author_id uuid NOT NULL REFERENCES public.authors (id),
      title text NOT NULL,
      state public.post_state NOT NULL DEFAULT 'draft',
      meta jsonb,
      price numeric(10, 2),
      created_at timestamptz NOT NULL DEFAULT '2026-01-02T03:04:05Z'
    );
    INSERT INTO public.authors VALUES ('${ADA}', 'Ada', '1815-12-10'), ('${BOB}', 'Bob', NULL);
    INSERT INTO public.posts (author_id, title, state, meta, price) VALUES
      ('${ADA}', 'Engines', 'published', '{"tags": ["math"]}', 9.99),
      ('${ADA}', 'Notes', 'draft', NULL, NULL),
      ('${BOB}', 'Bobs post', 'published', NULL, 1.50);
    ALTER TABLE public.posts ENABLE ROW LEVEL SECURITY;
    CREATE POLICY read_published ON public.posts FOR SELECT USING (state = 'published' OR author_id = auth.uid());
    CREATE POLICY write_own ON public.posts FOR INSERT TO authenticated WITH CHECK (author_id = auth.uid());
    CREATE POLICY update_own ON public.posts FOR UPDATE TO authenticated USING (author_id = auth.uid());
    CREATE POLICY delete_own ON public.posts FOR DELETE TO authenticated USING (author_id = auth.uid());
    GRANT SELECT ON public.authors, public.posts TO anon, authenticated;
    GRANT INSERT, UPDATE, DELETE ON public.posts TO authenticated;
  `);
  await s.ctx.schema.load();
});

after(async () => {
  await s.close();
});

const gql = async (query: string, variables?: object, key = anon, extra: Record<string, string> = {}) => {
  const headers: Record<string, string> = { apikey: anon, ...extra };
  if (key !== anon) headers.authorization = `Bearer ${key}`;
  const r = await s.app.inject({
    method: 'POST',
    url: '/graphql/v1',
    headers,
    payload: { query, variables },
    remoteAddress: newIp(),
  });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};

test('collections with filters, ordering, pagination and relationships, under RLS', async () => {
  const r = await gql(`{
    postsCollection(orderBy: [{ title: AscNullsLast }]) {
      totalCount
      edges { cursor node { nodeId id title state meta price created_at authors { name born } } }
      pageInfo { hasNextPage hasPreviousPage endCursor }
    }
  }`);
  assert.equal(r.errors, undefined, JSON.stringify(r.errors));
  const c = r.data.postsCollection;
  assert.equal(c.totalCount, 2, 'anon sees only published posts');
  assert.deepEqual(
    c.edges.map((e: { node: { title: string } }) => e.node.title),
    ['Bobs post', 'Engines'],
  );
  const engines = c.edges[1].node;
  assert.equal(engines.state, 'published');
  assert.equal(engines.meta, '{"tags": ["math"]}');
  assert.equal(engines.price, '9.99');
  assert.equal(typeof engines.id, 'string', 'bigint as a string');
  assert.match(engines.created_at, /^2026-01-02T03:04:05/);
  assert.deepEqual(engines.authors, { name: 'Ada', born: '1815-12-10' });

  // Ada also sees her draft; filters and pagination.
  const mine = await gql(
    `{ postsCollection(filter: { author_id: { eq: "${ADA}" } }, first: 1) {
      edges { node { title } } pageInfo { hasNextPage endCursor } } }`,
    undefined,
    ada,
  );
  assert.equal(mine.data.postsCollection.edges.length, 1);
  assert.equal(mine.data.postsCollection.pageInfo.hasNextPage, true);
  const next = await gql(
    `query($after: Cursor) { postsCollection(filter: { author_id: { eq: "${ADA}" } }, first: 1, after: $after) {
      edges { node { title } } pageInfo { hasNextPage } } }`,
    { after: mine.data.postsCollection.pageInfo.endCursor },
    ada,
  );
  assert.equal(next.data.postsCollection.pageInfo.hasNextPage, false);
  assert.notEqual(next.data.postsCollection.edges[0].node.title, mine.data.postsCollection.edges[0].node.title);

  const logic =
    await gql(`{ postsCollection(filter: { or: [{ title: { startsWith: "Eng" } }, { price: { lt: "2" } }], not: { state: { eq: draft } } }) {
      edges { node { title } } } }`);
  assert.deepEqual(logic.data.postsCollection.edges.map((e: { node: { title: string } }) => e.node.title).sort(), [
    'Bobs post',
    'Engines',
  ]);
  const isNull = await gql(`{ authorsCollection(filter: { born: { is: NULL } }) { edges { node { name } } } }`);
  assert.deepEqual(isNull.data.authorsCollection.edges, [{ node: { name: 'Bob' } }]);

  // One-to-many from the other side, with its own arguments.
  const back = await gql(
    `{ authorsCollection(orderBy: [{ name: AscNullsFirst }]) { edges { node { name postsCollection(first: 5) { totalCount } } } } }`,
    undefined,
    ada,
  );
  assert.deepEqual(
    back.data.authorsCollection.edges.map((e: { node: { name: string; postsCollection: { totalCount: number } } }) => [
      e.node.name,
      e.node.postsCollection.totalCount,
    ]),
    [
      ['Ada', 2],
      ['Bob', 1],
    ],
  );

  // node(nodeId:)
  const node = await gql(`query($id: ID!) { node(nodeId: $id) { ... on posts { title } } }`, { id: engines.nodeId });
  assert.deepEqual(node.data.node, { title: 'Engines' });
});

test('mutations: insert, update and delete with RLS and atMost; all or nothing', async () => {
  const ins = await gql(
    `mutation($o: [postsInsertInput!]!) { insertIntopostsCollection(objects: $o) { affectedCount records { title state authors { name } } } }`,
    { o: [{ author_id: ADA, title: 'New', meta: '{"a":1}' }] },
    ada,
  );
  assert.equal(ins.errors, undefined, JSON.stringify(ins.errors));
  assert.deepEqual(ins.data.insertIntopostsCollection, {
    affectedCount: 1,
    records: [{ title: 'New', state: 'draft', authors: { name: 'Ada' } }],
  });

  const notMine = await gql(
    `mutation { insertIntopostsCollection(objects: [{ author_id: "${BOB}", title: "Forged" }]) { affectedCount } }`,
    undefined,
    ada,
  );
  assert.match(notMine.errors[0].message, /row-level security/);
  assert.equal(notMine.data, null);

  const upd = await gql(
    `mutation { updatepostsCollection(set: { state: published }, filter: { title: { eq: "New" } }) { affectedCount records { state } } }`,
    undefined,
    ada,
  );
  assert.deepEqual(upd.data.updatepostsCollection, { affectedCount: 1, records: [{ state: 'published' }] });
  // Bob's post is invisible to Ada's update: nothing affected.
  const other = await gql(
    `mutation { updatepostsCollection(set: { title: "x" }, filter: { title: { eq: "Bobs post" } }) { affectedCount } }`,
    undefined,
    ada,
  );
  assert.equal(other.data.updatepostsCollection.affectedCount, 0);

  const tooMany = await gql(
    `mutation { deleteFrompostsCollection(filter: { author_id: { eq: "${ADA}" } }) { affectedCount } }`,
    undefined,
    ada,
  );
  assert.match(tooMany.errors[0].message, /more than atMost \(1\)/);
  const count = async () =>
    (await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.posts WHERE author_id = $1`, [ADA])).rows[0].n;
  assert.equal(await count(), 3, 'rolled back');

  // Two mutations in one request: the second fails, so the first is undone too.
  const both = await gql(
    `mutation {
      a: insertIntopostsCollection(objects: [{ author_id: "${ADA}", title: "One" }]) { affectedCount }
      b: insertIntopostsCollection(objects: [{ author_id: "${BOB}", title: "Two" }]) { affectedCount } }`,
    undefined,
    ada,
  );
  assert.ok(both.errors.length);
  assert.equal(await count(), 3);

  const del = await gql(
    `mutation { deleteFrompostsCollection(filter: { title: { eq: "New" } }) { affectedCount records { title } } }`,
    undefined,
    ada,
  );
  assert.deepEqual(del.data.deleteFrompostsCollection, { affectedCount: 1, records: [{ title: 'New' }] });

  // anon can't write (no grant).
  const anonWrite = await gql(
    `mutation { deleteFrompostsCollection(filter: { title: { eq: "Engines" } }) { affectedCount } }`,
  );
  assert.match(anonWrite.errors[0].message, /permission denied/);
});

test('validation, depth limit, introspection, and schema changes', async () => {
  assert.match((await gql(`{ nope }`)).errors[0].message, /Cannot query field "nope"/);
  assert.match((await gql(`{ postsCollection(`)).errors[0].message, /Syntax Error/);
  // authors -> posts -> authors -> ... deeper than the limit.
  let deep = 'name';
  for (let i = 0; i < 4; i++) deep = `authors { postsCollection { edges { node { ${deep} } } } }`;
  deep = `{ postsCollection { edges { node { ${deep} } } } }`;
  assert.match((await gql(deep)).errors[0].message, /nest at most/);
  const intro = await gql(`{ __type(name: "posts") { fields { name } } }`);
  assert.ok(intro.data.__type.fields.some((f: { name: string }) => f.name === 'authors'));
  assert.match((await gql(`subscription { postsCollection { totalCount } }`)).errors[0].message, /./);

  await s.ctx.db.query(
    `CREATE TABLE public.tags (id int PRIMARY KEY, label text); GRANT SELECT ON public.tags TO anon`,
  );
  await s.ctx.schema.load();
  assert.deepEqual((await gql(`{ tagsCollection { totalCount } }`)).data, { tagsCollection: { totalCount: 0 } });

  // Tokens: reading needs data:read, mutations data:write.
  const tok = async (scopes: string[]) =>
    (
      await s.app.inject({
        method: 'POST',
        url: '/admin/v1/tokens',
        headers: { apikey: service },
        payload: { name: `g${scopes}`, scopes },
        remoteAddress: newIp(),
      })
    ).json().token;
  const reader = await tok(['data:read']);
  const q = await s.app.inject({
    method: 'POST',
    url: '/graphql/v1',
    headers: { authorization: `Bearer ${reader}` },
    payload: { query: '{ tagsCollection { totalCount } }' },
    remoteAddress: newIp(),
  });
  assert.equal(q.statusCode, 200, q.body);
  const m = await s.app.inject({
    method: 'POST',
    url: '/graphql/v1',
    headers: { authorization: `Bearer ${reader}` },
    payload: { query: 'mutation { deleteFromtagsCollection(filter: { id: { eq: 1 } }) { affectedCount } }' },
    remoteAddress: newIp(),
  });
  assert.equal(m.statusCode, 403);
});

test('to-many relations are batched: one query for all parents, the same pages as one by one (M6.5)', async () => {
  // More authors and posts, so pages and counts differ per parent.
  const ids = Array.from({ length: 6 }, (_, i) => `00000000-0000-0000-0000-0000000001${String(i).padStart(2, '0')}`);
  await s.ctx.db.query(
    `INSERT INTO public.authors (id, name) SELECT unnest($1::uuid[]), 'Writer ' || generate_series(1, 6)`,
    [ids],
  );
  await s.ctx.db.query(
    `INSERT INTO public.posts (author_id, title, state)
       SELECT a, 'Post ' || n || ' of ' || a, CASE WHEN n % 3 = 0 THEN 'draft' ELSE 'published' END::public.post_state
         FROM unnest($1::uuid[]) WITH ORDINALITY AS x(a, i), generate_series(1, (i::int) + 1) AS n`,
    [ids],
  );
  const pg = await import('pg');
  const sent: string[] = [];
  const orig = pg.default.Client.prototype.query;
  const count =
    <T>(fn: () => Promise<T>) =>
    async () => {
      sent.length = 0;
      (pg.default.Client.prototype as unknown as { query: unknown }).query = function (
        this: unknown,
        q: unknown,
        ...rest: unknown[]
      ) {
        const text = typeof q === 'string' ? q : String((q as { text?: string })?.text);
        if (/FROM "public"\."posts"/.test(text)) sent.push(text);
        return (orig as (...x: unknown[]) => unknown).call(this, q, ...rest);
      };
      try {
        return await fn();
      } finally {
        pg.default.Client.prototype.query = orig;
      }
    };
  const nested = `{
    authorsCollection(orderBy: [{ name: AscNullsLast }]) {
      edges { node { id name
        postsCollection(first: 2, offset: 1, orderBy: [{ title: DescNullsLast }], filter: { title: { like: "Post%" } }) {
          totalCount
          edges { cursor node { title state } }
          pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
        }
      } }
    }
  }`;
  for (const key of [anon, ada]) {
    const r = await count(() => gql(nested, undefined, key))();
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    // One page query and one count for all eight authors, not sixteen.
    assert.equal(sent.length, 2, sent.join('\n---\n'));
    // The same answer as asking for each author's posts on their own.
    for (const e of r.data.authorsCollection.edges) {
      const one = await gql(
        `query($a: UUID) { postsCollection(first: 2, offset: 1, orderBy: [{ title: DescNullsLast }],
            filter: { author_id: { eq: $a }, title: { like: "Post%" } }) {
          totalCount edges { cursor node { title state } } pageInfo { hasNextPage hasPreviousPage startCursor endCursor } } }`,
        { a: e.node.id },
        key,
      );
      assert.equal(one.errors, undefined, JSON.stringify(one.errors));
      assert.deepEqual(e.node.postsCollection, one.data.postsCollection, e.node.name);
    }
  }
  // Under RLS the drafts of the eight authors are hidden from anon.
  const anonCount = (await gql(`{ authorsCollection { edges { node { postsCollection { totalCount } } } } }`)).data;
  const total = anonCount.authorsCollection.edges.reduce(
    (n: number, e: { node: { postsCollection: { totalCount: number } } }) => n + e.node.postsCollection.totalCount,
    0,
  );
  assert.equal(
    total,
    (await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.posts WHERE state = 'published'`)).rows[0].n,
  );
});
