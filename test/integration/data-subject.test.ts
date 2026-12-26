import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { Server } from '../../src/server.js';
import { readTar } from '../../src/backup/tar.js';
import { freshServer, newIp } from './helpers.js';

/**
 * Data-subject requests: exporting what BautaBase holds about one user (auth records, files and rows in
 * the project's tables found by foreign key or mapping), and erasing it after a dry run.
 */
let s: Server;
let anon: string;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_data_subject');
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.profiles (id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE, bio text);
    CREATE TABLE public.posts (id serial PRIMARY KEY, author uuid REFERENCES auth.users(id), title text, body text);
    CREATE TABLE public.comments (id serial PRIMARY KEY, user_ref text NOT NULL, body text);
    CREATE TABLE public.orders (id serial PRIMARY KEY, customer uuid, address text, total int);
  `);
  await s.ctx.schema.load();
  for (const [id, extra] of [
    ['docs', {}],
    ['history', { versioning: true }],
  ] as const)
    await call('POST', '/storage/v1/bucket', service, { id, public: false, ...extra });
});

after(async () => {
  await s?.close();
});

function call(method: string, url: string, key: string, payload?: unknown, headers: Record<string, string> = {}) {
  return s.app.inject({
    method: method as 'GET',
    url,
    payload: payload as object,
    headers: { apikey: key, ...headers },
    remoteAddress: newIp(),
  });
}

async function signUp(email: string) {
  const r = await call('POST', '/auth/v1/signup', anon, { email, password: 'data subject passphrase' });
  assert.equal(r.statusCode, 200, r.body);
  const b = r.json();
  return { id: b.user.id as string, token: b.access_token as string };
}

const asUser = (token: string) => ({ authorization: `Bearer ${token}` });

async function seed(email: string) {
  const u = await signUp(email);
  await s.ctx.db.query(
    `INSERT INTO public.profiles VALUES ($1, 'likes hiking');
     INSERT INTO public.posts (author, title, body) VALUES ($1, 'Hello', 'my phone is 555'), ($1, 'Again', 'more');
     INSERT INTO public.comments (user_ref, body) VALUES ($1::text, 'nice');
     INSERT INTO public.orders (customer, address, total) VALUES ($1, '1 Main St', 10);`.replace(/\$1/g, `'${u.id}'`),
  );
  const p = email.split('@')[0];
  for (const [bucket, name, body] of [
    ['docs', `${p}/note.txt`, 'private note'],
    ['history', `${p}/cv.txt`, 'version one'],
    ['history', `${p}/cv.txt`, 'version two'],
  ]) {
    const r = await call('POST', `/storage/v1/object/${bucket}/${name}`, anon, body, {
      ...asUser(u.token),
      'content-type': 'text/plain',
      'x-upsert': 'true',
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  return u;
}

const mapping = [
  {
    table_schema: 'public',
    table_name: 'posts',
    column_name: 'author',
    action: 'anonymise',
    anonymise_columns: ['body'],
  },
  { table_schema: 'public', table_name: 'comments', column_name: 'user_ref', action: 'delete' },
  { table_schema: 'public', table_name: 'orders', column_name: 'customer', action: 'set_null' },
];

test('columns: foreign keys are found, and the mapping is validated and saved', async () => {
  const r = await call('GET', '/admin/v1/auth/data-subject/columns', service);
  assert.equal(r.statusCode, 200, r.body);
  const cols = r.json().columns as any[];
  const profiles = cols.find((c) => c.table === 'profiles');
  assert.equal(profiles.effect, 'delete');
  assert.equal(profiles.by, 'foreign_key');
  const posts = cols.find((c) => c.table === 'posts');
  assert.match(posts.problem, /foreign key stops/, 'a NO ACTION foreign key needs a mapping');
  assert.ok(!cols.some((c) => c.schema === 'bauta' || c.schema === 'auth'), 'BautaBase’s own tables are not listed');
  assert.equal(r.json().self_export, false);

  for (const bad of [
    [{ table_schema: 'public', table_name: 'orders', column_name: 'nope', action: 'delete' }],
    [{ table_schema: 'public', table_name: 'orders', column_name: 'total', action: 'delete' }],
    [{ table_schema: 'bauta', table_name: 'erasures', column_name: 'created_by', action: 'delete' }],
    [{ table_schema: 'public', table_name: 'orders', column_name: 'customer', action: 'shred' }],
    [{ table_schema: 'public', table_name: 'orders', column_name: 'customer', action: 'anonymise' }],
  ])
    assert.equal(
      (await call('PUT', '/admin/v1/auth/data-subject/columns', service, { columns: bad })).statusCode,
      400,
      JSON.stringify(bad),
    );

  const saved = await call('PUT', '/admin/v1/auth/data-subject/columns', service, { columns: mapping });
  assert.equal(saved.statusCode, 200, saved.body);
  const after = saved.json().columns as any[];
  assert.equal(after.find((c: any) => c.table === 'posts').effect, 'anonymise');
  assert.equal(after.find((c: any) => c.table === 'posts').source, 'both');
  assert.equal(after.find((c: any) => c.table === 'posts').problem, null);
  assert.equal(after.find((c: any) => c.table === 'comments').source, 'mapping');
  assert.deepEqual(after.find((c: any) => c.table === 'orders').text_columns, ['address']);
});

test('export: the user, their auth records, files and rows, without secrets', async () => {
  const u = await seed('export.me@example.com');
  const r = await call('GET', `/admin/v1/auth/users/${u.id}/export`, service);
  assert.equal(r.statusCode, 200, r.body);
  assert.match(String(r.headers['content-disposition']), /attachment; filename="user-.*\.json"/);
  const doc = r.json();
  assert.equal(doc.user.email, 'export.me@example.com');
  assert.ok(!('password_hash' in doc.user));
  assert.ok(!r.body.includes('scrypt') && !r.body.includes('token_hash'));
  assert.equal(doc.sessions.length, 1);
  assert.ok(doc.auth_audit.some((e: any) => e.payload.action === 'user_signedup'));
  const rows = (table: string) => doc.tables.find((t: any) => t.table === table).rows;
  assert.equal(rows('profiles')[0].bio, 'likes hiking');
  assert.equal(rows('posts').length, 2);
  assert.equal(rows('comments')[0].body, 'nice');
  assert.equal(rows('orders')[0].address, '1 Main St');
  assert.deepEqual(doc.storage.objects.map((o: any) => `${o.bucket}/${o.name}`).sort(), [
    'docs/export.me/note.txt',
    'history/export.me/cv.txt',
  ]);
  assert.equal(doc.storage.versions.length, 1, 'the replaced version of cv.txt');

  const tar = await call('GET', `/admin/v1/auth/users/${u.id}/export?files=true`, service);
  assert.equal(tar.statusCode, 200, tar.body);
  const files: Record<string, string> = {};
  await readTar(Readable.from([tar.rawPayload]), async (name, data) => {
    files[name] = data.toString();
  });
  assert.equal(JSON.parse(files['export.json']).user.id, u.id);
  assert.equal(files['files/docs/export.me/note.txt'], 'private note');
  assert.equal(files['files/history/export.me/cv.txt'], 'version two');
  const audited = await s.ctx.db.query(
    `SELECT detail FROM bauta.audit_log WHERE action = 'user.export' AND target = $1`,
    [u.id],
  );
  assert.equal(audited.rowCount, 2);
  assert.equal((await call('GET', `/admin/v1/auth/users/not-a-user/export`, service)).statusCode, 404);
});

test('erasure: dry run, fingerprint and typed confirmation, then one transaction', async () => {
  const u = await seed('erase.me@example.com');
  const other = await seed('keep.me@example.com');
  const url = `/admin/v1/auth/users/${u.id}/erase`;
  const dry = await call('POST', url, service, { dry_run: true });
  assert.equal(dry.statusCode, 200, dry.body);
  const plan = dry.json();
  assert.equal(plan.confirm_with, 'erase.me@example.com');
  assert.deepEqual(plan.blockers, []);
  const t = (table: string) => plan.tables.find((x: any) => x.table === table);
  assert.deepEqual([t('profiles').effect, t('profiles').by, t('profiles').rows], ['delete', 'foreign_key', 1]);
  assert.deepEqual([t('posts').effect, t('posts').rows], ['anonymise', 2]);
  assert.deepEqual([t('comments').effect, t('comments').rows], ['delete', 1]);
  assert.deepEqual([t('orders').effect, t('orders').rows], ['set_null', 1]);
  assert.equal(plan.auth.sessions, 1);
  assert.deepEqual([plan.storage.objects, plan.storage.versions], [2, 1]);
  assert.equal(await s.ctx.db.query(`SELECT 1 FROM auth.users WHERE id = $1`, [u.id]).then((r) => r.rowCount), 1);

  assert.equal((await call('POST', url, service, { confirm: plan.confirm_with })).json().error, 'dry_run_required');
  const wrong = await call('POST', url, service, { fingerprint: plan.fingerprint, confirm: 'someone@else' });
  assert.equal(wrong.json().error, 'confirmation_mismatch');
  const stale = await call('POST', url, service, { fingerprint: 'x'.repeat(32), confirm: plan.confirm_with });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().error, 'plan_changed');

  const fileIds = (
    await s.ctx.db.query(
      `SELECT id, bucket_id FROM storage.objects WHERE owner = $1 UNION ALL SELECT id, bucket_id FROM storage.object_versions WHERE owner = $1`,
      [u.id],
    )
  ).rows;
  assert.equal(fileIds.length, 3);

  const done = await call('POST', url, service, { fingerprint: plan.fingerprint, confirm: plan.confirm_with });
  assert.equal(done.statusCode, 200, done.body);
  const { erasure_id, file_errors } = done.json();
  assert.equal(file_errors, 0);

  const q = async (sql: string, p: unknown[] = []) => (await s.ctx.db.query(sql, p)).rows;
  assert.equal((await q(`SELECT 1 FROM auth.users WHERE id = $1`, [u.id])).length, 0);
  assert.equal((await q(`SELECT 1 FROM public.profiles WHERE id = $1`, [u.id])).length, 0);
  assert.deepEqual(await q(`SELECT author, title, body FROM public.posts WHERE author IS NULL ORDER BY id`), [
    { author: null, title: 'Hello', body: '[erased]' },
    { author: null, title: 'Again', body: '[erased]' },
  ]);
  assert.equal((await q(`SELECT 1 FROM public.comments WHERE user_ref = $1`, [u.id])).length, 0);
  assert.deepEqual(await q(`SELECT customer, address FROM public.orders WHERE customer IS NULL`), [
    { customer: null, address: '1 Main St' },
  ]);
  assert.equal((await q(`SELECT 1 FROM storage.objects WHERE owner = $1`, [u.id])).length, 0);
  assert.equal((await q(`SELECT 1 FROM storage.object_versions WHERE owner = $1`, [u.id])).length, 0);
  for (const f of fileIds) assert.equal(await s.storage.store.get(f.bucket_id, f.id), null, 'the stored file is gone');

  // The session ended: the user's access token no longer works.
  assert.equal((await call('GET', '/auth/v1/user', anon, undefined, asUser(u.token))).statusCode, 401);

  // Nothing personal is left in the records of the erasure.
  const trail = JSON.stringify(
    await q(`SELECT payload, ip_address FROM auth.audit_log_entries WHERE payload::text LIKE '%' || $1 || '%'`, [
      erasure_id,
    ]),
  );
  assert.ok(trail.includes('user_erased'));
  assert.ok(!trail.includes(u.id) && !trail.includes('erase.me'));
  assert.equal(
    (await q(`SELECT 1 FROM auth.audit_log_entries WHERE payload::text LIKE '%' || $1 || '%'`, [u.id])).length,
    0,
    'the auth trail no longer names the user',
  );
  const adminAudit = await q(`SELECT target, detail FROM bauta.audit_log WHERE action = 'user.erase'`);
  assert.equal(adminAudit.length, 1);
  assert.equal(adminAudit[0].target, erasure_id);
  assert.ok(!JSON.stringify(adminAudit).includes(u.id) && !JSON.stringify(adminAudit).includes('erase.me'));
  const list = await call('GET', '/admin/v1/auth/erasures', service);
  assert.equal(list.statusCode, 200);
  assert.equal(list.json()[0].id, erasure_id);
  assert.ok(!list.body.includes(u.id) && !list.body.includes('erase.me'));

  // Someone else's data is untouched.
  assert.equal((await q(`SELECT 1 FROM public.posts WHERE author = $1`, [other.id])).length, 2);
  assert.equal((await q(`SELECT 1 FROM storage.objects WHERE owner = $1`, [other.id])).length, 2);
  assert.equal((await call('GET', '/auth/v1/user', anon, undefined, asUser(other.token))).statusCode, 200);
});

test('erasure is blocked by files under compliance retention, and nothing changes', async () => {
  await call('POST', '/storage/v1/bucket', service, { id: 'locked', retention_mode: 'compliance', retention_days: 30 });
  const u = await signUp('locked.files@example.com');
  const up = await call('POST', '/storage/v1/object/locked/kept.txt', anon, 'kept', {
    ...asUser(u.token),
    'content-type': 'text/plain',
  });
  assert.equal(up.statusCode, 200, up.body);
  const url = `/admin/v1/auth/users/${u.id}/erase`;
  const plan = (await call('POST', url, service, { dry_run: true })).json();
  assert.match(plan.blockers.join(), /locked\/kept\.txt: under compliance retention/);
  const r = await call('POST', url, service, { fingerprint: plan.fingerprint, confirm: plan.confirm_with });
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().error, 'erasure_blocked');
  assert.equal((await s.ctx.db.query(`SELECT 1 FROM auth.users WHERE id = $1`, [u.id])).rowCount, 1);
});

test('access tokens need every permission the export or erasure touches', async () => {
  const u = await seed('perm.check@example.com');
  const token = async (scopes: string[]) =>
    (await call('POST', '/admin/v1/tokens', service, { name: `ds-${scopes.join('-')}`, scopes })).json()
      .token as string;
  const reader = await token(['data:read']);
  assert.equal((await call('GET', `/admin/v1/auth/users/${u.id}/export`, reader)).statusCode, 200);
  const files = await call('GET', `/admin/v1/auth/users/${u.id}/export?files=true`, reader);
  assert.equal(files.statusCode, 403);
  assert.match(files.json().message, /storage:read/);
  const users = await token(['users:read', 'users:write']);
  assert.equal((await call('GET', `/admin/v1/auth/users/${u.id}/export`, users)).statusCode, 403);
  assert.equal((await call('POST', `/admin/v1/auth/users/${u.id}/erase`, users, { dry_run: true })).statusCode, 403);
  const writer = await token(['data:write']);
  const r = await call('POST', `/admin/v1/auth/users/${u.id}/erase`, writer, { dry_run: true });
  assert.equal(r.statusCode, 403);
  assert.match(r.json().message, /users:write/);
  const all = await token(['data:write', 'users:write', 'storage:write']);
  assert.equal((await call('POST', `/admin/v1/auth/users/${u.id}/erase`, all, { dry_run: true })).statusCode, 200);
  assert.equal((await call('PUT', '/admin/v1/auth/data-subject/columns', reader, { columns: [] })).statusCode, 403);
});

test('self-service export is off by default, and rate-limited when on', async () => {
  const u = await signUp('self.export@example.com');
  const r = await call('GET', '/auth/v1/user/export', anon, undefined, asUser(u.token));
  assert.equal(r.statusCode, 404);
  assert.equal(r.json().error, 'feature_disabled');
  s.ctx.cfg.auth.selfExport = true;
  try {
    const ok = await call('GET', '/auth/v1/user/export', anon, undefined, asUser(u.token));
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().user.id, u.id);
    const again = await call('GET', '/auth/v1/user/export', anon, undefined, asUser(u.token));
    assert.equal(again.statusCode, 429);
    assert.equal((await call('GET', '/auth/v1/user/export', anon)).statusCode, 401, 'needs a signed-in user');
  } finally {
    s.ctx.cfg.auth.selfExport = false;
  }
});
