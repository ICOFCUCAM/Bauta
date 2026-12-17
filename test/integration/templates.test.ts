import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';
import { PROJECT_TEMPLATES, githubWorkflow, gitlabPipeline } from '../../src/cli/templates.js';
import { main } from '../../src/cli/index.js';
import { analyze } from '../../src/schema/advisor.js';

/** Project templates, framework starters and CI pipelines (design 10). */
const DB = 'bauta_test_templates';
let s: Server;
const ADA = '00000000-0000-0000-0000-000000000001';
const BOB = '00000000-0000-0000-0000-000000000002';

before(async () => {
  s = await freshServer(DB);
  // Every template applies on a fresh project (they use different tables, so all fit in one).
  for (const t of Object.values(PROJECT_TEMPLATES)) {
    await s.ctx.db.query(t.migration[1]);
    await s.ctx.db.query(t.seed);
  }
  await s.ctx.db.query(`INSERT INTO auth.users (id, email) VALUES ('${BOB}', 'bob@example.com')`);
  await s.ctx.schema.load();
});

after(async () => {
  await s.close();
});

const as = async (user: string | null) =>
  user ? await s.ctx.jwt.signClaims({ sub: user, role: 'authenticated' }) : await s.ctx.jwt.anonKey;
const rest = async (method: 'GET' | 'POST', url: string, user: string | null, payload?: object) => {
  const key = await as(user);
  return s.app.inject({
    method,
    url,
    headers: {
      apikey: await s.ctx.jwt.anonKey,
      ...(user ? { authorization: `Bearer ${key}` } : {}),
      prefer: 'return=representation',
    },
    remoteAddress: newIp(),
    ...(payload ? { payload } : {}),
  });
};

test('templates are secure: every table has RLS, and the advisor finds no security problems', async () => {
  const found = await analyze(s.ctx.db);
  const security = found.filter((f) => f.category === 'security' && f.level === 'warn');
  assert.deepEqual(
    security.map((f) => f.title),
    [],
  );
  assert.ok(!found.some((f) => f.kind === 'unindexed_foreign_key'), 'foreign keys are indexed');
  assert.ok(!found.some((f) => f.kind === 'no_primary_key'));
});

test('todo: users see only their own', async () => {
  assert.equal((await rest('GET', '/rest/v1/todos', ADA)).json().length, 1);
  assert.equal((await rest('GET', '/rest/v1/todos', BOB)).json().length, 0);
  assert.equal((await rest('GET', '/rest/v1/todos', null)).statusCode, 403);
});

test('blog: published posts are public, comments need a profile', async () => {
  assert.equal(
    (await rest('GET', '/rest/v1/posts?select=title,author:profiles(display_name)', null)).json()[0].author
      .display_name,
    'Ada',
  );
  const c = await rest('POST', '/rest/v1/comments', ADA, { post_id: 1, body: 'First!' });
  assert.equal(c.statusCode, 201, c.body);
});

test('team: create_team makes the creator owner; non-members see nothing', async () => {
  const r = await rest('POST', '/rest/v1/rpc/create_team', BOB, { name: 'Bob’s team' });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual((await rest('GET', '/rest/v1/teams?select=name&order=name', BOB)).json(), [{ name: 'Bob’s team' }]);
  assert.equal((await rest('GET', '/rest/v1/projects', BOB)).json().length, 0, 'not a member of Ada’s team');
  assert.equal((await rest('GET', '/rest/v1/projects', ADA)).json().length, 1);
  // The membership helpers are not part of the API.
  for (const fn of ['is_member', 'is_owner', 'in_room', 'add_team_owner'])
    assert.equal((await rest('POST', `/rest/v1/rpc/${fn}`, ADA, {})).statusCode, 404, fn);
});

test('chat: only room members read and post', async () => {
  assert.equal((await rest('POST', '/rest/v1/messages', ADA, { room_id: 1, body: 'hi' })).statusCode, 403);
  assert.equal((await rest('POST', '/rest/v1/room_members', ADA, { room_id: 1, user_id: ADA })).statusCode, 201);
  assert.equal((await rest('POST', '/rest/v1/messages', ADA, { room_id: 1, body: 'hi' })).statusCode, 201);
  assert.equal((await rest('GET', '/rest/v1/messages', BOB)).json().length, 0);
  const trig = await s.ctx.db.query(
    `SELECT 1 FROM pg_trigger WHERE tgname = 'bauta_realtime' AND tgrelid = 'public.messages'::regclass`,
  );
  assert.equal(trig.rowCount, 1, 'live updates on');
});

test('init --template --framework, templates and ci commands', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tpl-'));
  const out: string[] = [];
  const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
  const cwd = process.cwd();
  try {
    assert.equal(await main(['init', dir, '--template', 'team', '--framework', 'nextjs'], io), 0, out.join('\n'));
    assert.match(await readFile(path.join(dir, 'bauta', 'migrations', '0001_create_teams.sql'), 'utf8'), /create_team/);
    assert.match(await readFile(path.join(dir, 'lib', 'bauta.ts'), 'utf8'), /NEXT_PUBLIC_BAUTA_URL/);
    assert.match(
      await readFile(path.join(dir, '.env.local.example'), 'utf8'),
      /NEXT_PUBLIC_BAUTA_URL=http:\/\/localhost:54321/,
    );
    assert.ok(out.some((l) => /Next steps/.test(l)));
    assert.equal(await main(['init', path.join(dir, 'x'), '--template', 'nope'], io), 1);
    out.length = 0;
    assert.equal(await main(['templates'], io), 0);
    assert.ok(out.some((l) => /chat/.test(l)) && out.some((l) => /sveltekit/.test(l)));
    process.chdir(dir);
    assert.equal(await main(['ci', 'github', '--preview-branches'], io), 0, out.join('\n'));
    const wf = await readFile(path.join(dir, '.github', 'workflows', 'bauta.yml'), 'utf8');
    assert.match(wf, /migration up --dry-run --remote/);
    assert.match(wf, /branch create pr-\$\{\{ github\.event\.number \}\}/);
    assert.equal(await main(['ci', 'github'], io), 1, 'refuses to overwrite');
    assert.equal(await main(['ci', 'gitlab'], io), 0);
    assert.ok(existsSync(path.join(dir, '.gitlab-ci.yml')));
  } finally {
    process.chdir(cwd);
    await rm(dir, { recursive: true, force: true });
  }
  assert.doesNotMatch(gitlabPipeline({ previewBranches: false }), /branch create/);
  assert.match(githubWorkflow({ previewBranches: false }), /functions deploy --remote/);
});
