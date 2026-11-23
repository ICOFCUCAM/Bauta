import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let service: string;
let anon: string;

before(async () => {
  s = await freshServer('stopalava_test_embed');
  service = await s.ctx.jwt.serviceKey;
  anon = await s.ctx.jwt.anonKey;
  await s.ctx.db.query(`
    CREATE TABLE public.authors (id int PRIMARY KEY, name text NOT NULL, profile jsonb NOT NULL DEFAULT '{}');
    CREATE TABLE public.posts (
      id int PRIMARY KEY,
      author_id int NOT NULL REFERENCES public.authors(id),
      editor_id int REFERENCES public.authors(id),
      title text NOT NULL
    );
    CREATE TABLE public.comments (
      id int PRIMARY KEY,
      post_id int NOT NULL REFERENCES public.posts(id),
      body text NOT NULL,
      approved boolean NOT NULL DEFAULT false
    );
    CREATE TABLE public.tags (id int PRIMARY KEY, label text NOT NULL);
    CREATE TABLE public.post_tags (
      post_id int REFERENCES public.posts(id),
      tag_id int REFERENCES public.tags(id),
      PRIMARY KEY (post_id, tag_id)
    );

    INSERT INTO public.authors VALUES (1, 'Ada', '{"city":"London","links":{"site":"ada.dev"}}'), (2, 'Grace', '{"city":"NYC"}');
    INSERT INTO public.posts VALUES (10, 1, 2, 'Engines'), (11, 2, NULL, 'Compilers'), (12, 1, NULL, 'Notes');
    INSERT INTO public.comments VALUES (100, 10, 'great', true), (101, 10, 'spam', false), (102, 10, 'nice', true), (103, 11, 'wow', true);
    INSERT INTO public.tags VALUES (1, 'history'), (2, 'math');
    INSERT INTO public.post_tags VALUES (10, 1), (10, 2), (11, 2);

    -- Anonymous users may read everything except unapproved comments.
    GRANT SELECT ON public.authors, public.posts, public.comments, public.tags, public.post_tags TO anon;
    ALTER TABLE public.comments ENABLE ROW LEVEL SECURITY;
    CREATE POLICY approved_only ON public.comments FOR SELECT TO anon USING (approved);
  `);
  await s.ctx.schema.load();
});

after(async () => {
  await s.close();
});

const get = (url: string, key = anon) => s.app.inject({ url, remoteAddress: newIp(), headers: { apikey: key } });

test('many-to-one embeds an object, disambiguated by foreign key column', async () => {
  const r = await get(
    '/rest/v1/posts?select=id,title,author:authors!author_id(name),editor:authors!editor_id(name)&order=id',
  );
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), [
    { id: 10, title: 'Engines', author: { name: 'Ada' }, editor: { name: 'Grace' } },
    { id: 11, title: 'Compilers', author: { name: 'Grace' }, editor: null },
    { id: 12, title: 'Notes', author: { name: 'Ada' }, editor: null },
  ]);
});

test('ambiguous relationships ask for a hint', async () => {
  const r = await get('/rest/v1/posts?select=id,authors(name)');
  assert.equal(r.statusCode, 300);
  assert.equal(r.json().error, 'ambiguous_relationship');
});

test('one-to-many embeds an array, with RLS applied inside the embed', async () => {
  const r = await get('/rest/v1/posts?select=id,comments(id,body)&order=id');
  assert.deepEqual(r.json(), [
    {
      id: 10,
      comments: [
        { id: 100, body: 'great' },
        { id: 102, body: 'nice' },
      ],
    }, // "spam" is hidden by RLS
    { id: 11, comments: [{ id: 103, body: 'wow' }] },
    { id: 12, comments: [] },
  ]);
  const asService = await get('/rest/v1/posts?select=id,comments(id)&id=eq.10', service);
  assert.equal(asService.json()[0].comments.length, 3);
});

test('embedded filters, ordering and limits', async () => {
  const r = await get(
    '/rest/v1/posts?select=id,comments(id)&id=eq.10&comments.order=id.desc&comments.limit=1',
    service,
  );
  assert.deepEqual(r.json(), [{ id: 10, comments: [{ id: 102 }] }]);
  const f = await get('/rest/v1/posts?select=id,comments(body)&id=eq.10&comments.body=like.*a*', service);
  assert.deepEqual(f.json(), [{ id: 10, comments: [{ body: 'great' }, { body: 'spam' }] }]);
});

test('!inner keeps only parents with a matching child', async () => {
  const r = await get('/rest/v1/posts?select=id,comments!inner(id)&comments.body=eq.wow');
  assert.deepEqual(r.json(), [{ id: 11, comments: [{ id: 103 }] }]);
  const counted = await s.app.inject({
    url: '/rest/v1/posts?select=id,comments!inner(id)&comments.body=eq.wow',
    remoteAddress: newIp(),
    headers: { apikey: anon, prefer: 'count=exact' },
  });
  assert.equal(counted.headers['content-range'], '0-0/1');
});

test('many-to-many through a junction table', async () => {
  const r = await get('/rest/v1/posts?select=id,tags(label)&order=id&tags.order=label');
  assert.deepEqual(r.json(), [
    { id: 10, tags: [{ label: 'history' }, { label: 'math' }] },
    { id: 11, tags: [{ label: 'math' }] },
    { id: 12, tags: [] },
  ]);
});

test('nested embeds and star selection', async () => {
  const r = await get('/rest/v1/authors?select=name,posts!author_id(title,comments(body),tags(label))&id=eq.2');
  assert.deepEqual(r.json(), [
    { name: 'Grace', posts: [{ title: 'Compilers', comments: [{ body: 'wow' }], tags: [{ label: 'math' }] }] },
  ]);
  const star = await get('/rest/v1/comments?select=*,posts(title)&id=eq.103');
  assert.deepEqual(star.json(), [{ id: 103, post_id: 11, body: 'wow', approved: true, posts: { title: 'Compilers' } }]);
});

test('JSON paths in select, filters and ordering', async () => {
  const r = await get(
    '/rest/v1/authors?select=name,profile->>city,site:profile->links->>site&profile->>city=eq.London',
  );
  assert.deepEqual(r.json(), [{ name: 'Ada', city: 'London', site: 'ada.dev' }]);
  const ordered = await get('/rest/v1/authors?select=name&order=profile->>city.desc');
  assert.deepEqual(ordered.json(), [{ name: 'Grace' }, { name: 'Ada' }]);
});

test('mutations can return embedded resources', async () => {
  const r = await s.app.inject({
    method: 'POST',
    url: '/rest/v1/posts?select=id,author:authors!author_id(name)',
    remoteAddress: newIp(),
    headers: { apikey: service, prefer: 'return=representation' },
    payload: { id: 13, author_id: 2, title: 'New' },
  });
  assert.equal(r.statusCode, 201, r.body);
  assert.deepEqual(r.json(), [{ id: 13, author: { name: 'Grace' } }]);

  const upd = await s.app.inject({
    method: 'PATCH',
    url: '/rest/v1/posts?id=eq.13&select=title,author:authors!author_id(name)',
    remoteAddress: newIp(),
    headers: { apikey: service, prefer: 'return=representation' },
    payload: { title: 'Renamed', author_id: 1 },
  });
  assert.deepEqual(upd.json(), [{ title: 'Renamed', author: { name: 'Ada' } }]);

  const del = await s.app.inject({
    method: 'DELETE',
    url: '/rest/v1/posts?id=eq.13&select=id',
    remoteAddress: newIp(),
    headers: { apikey: service, prefer: 'return=representation' },
  });
  assert.deepEqual(del.json(), [{ id: 13 }]);
});

test('bad embeds are rejected with clear errors', async () => {
  assert.equal((await get('/rest/v1/posts?select=id,nonsense(id)')).json().error, 'unknown_relationship');
  assert.equal((await get('/rest/v1/posts?select=id&ghost.id=eq.1')).json().error, 'unknown_embed');
  assert.equal((await get('/rest/v1/posts?select=id,comments(nope)')).json().error, 'unknown_column');
});
