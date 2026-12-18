import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from '../../src/server.js';
import { githubSignatureOk } from '../../src/integrations/github.js';
import { freshServer, newIp } from './helpers.js';

/** The GitHub connection (batch 9 theme 8), against a stand-in for the GitHub API. */
const skip = !process.env.PG_BIN_DIR && 'PG_BIN_DIR not set';
const TOKEN = 'ghp_' + 'x'.repeat(36);
const SHA = (c: string) => c.repeat(40);
let s: Server;
let service: string;
let gh: HttpServer;
/** The repository's migrations at each commit. */
const commits: Record<string, Record<string, string>> = {};
const statuses: { sha: string; state: string; context: string; description: string }[] = [];
const hooks: { id: number; config: { secret: string; url: string } }[] = [];

before(async () => {
  if (skip) return;
  gh = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x');
      const json = (code: number, b: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(b));
      };
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(401, { message: 'Bad credentials' });
      const p = url.pathname;
      if (p === '/repos/acme/shop' && req.method === 'GET')
        return json(200, { full_name: 'acme/shop', default_branch: 'main', private: true });
      if (p === '/repos/acme/shop/hooks' && req.method === 'POST') {
        const h = { id: hooks.length + 1, ...JSON.parse(body) };
        hooks.push(h);
        return json(201, h);
      }
      if (p.startsWith('/repos/acme/shop/hooks/')) {
        if (req.method === 'PATCH') hooks[0].config = JSON.parse(body).config;
        if (req.method === 'DELETE') hooks.length = 0;
        return req.method === 'DELETE' ? (res.writeHead(204), res.end()) : json(200, hooks[0]);
      }
      if (p.startsWith('/repos/acme/shop/statuses/') && req.method === 'POST') {
        statuses.push({ sha: p.split('/').pop()!, ...JSON.parse(body) });
        return json(201, {});
      }
      if (p === '/repos/acme/shop/commits/main') return json(200, { sha: SHA('c') });
      const files = commits[url.searchParams.get('ref') ?? ''];
      if (p === '/repos/acme/shop/contents/db/migrations') {
        if (!files) return json(404, { message: 'Not Found' });
        return json(
          200,
          Object.keys(files).map((name) => ({ name, path: `db/migrations/${name}`, type: 'file' })),
        );
      }
      const m = /^\/repos\/acme\/shop\/contents\/db\/migrations\/(.+)$/.exec(p);
      if (m && files?.[m[1]] !== undefined) {
        res.writeHead(200, { 'content-type': 'text/plain' });
        return res.end(files[m[1]]);
      }
      json(404, { message: 'Not Found' });
    });
  });
  await new Promise<void>((r) => gh.listen(0, '127.0.0.1', r));
  s = await freshServer('bauta_test_github_connection', {
    GITHUB_API_URL: `http://127.0.0.1:${(gh.address() as AddressInfo).port}`,
  });
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  if (!s) return;
  for (const b of await s.branches.list()) await s.branches.remove(b.name).catch(() => {});
  await s.close();
  gh.close();
});

const req = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  s.app.inject({ method, url, headers: { apikey: service }, remoteAddress: newIp(), ...(payload ? { payload } : {}) });
let secret = '';
let delivery = 0;
const send = (event: string, payload: object, key = secret) => {
  const body = JSON.stringify({ repository: { full_name: 'acme/shop' }, ...payload });
  return s.app.inject({
    method: 'POST',
    url: '/github/v1/webhook',
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': `d-${++delivery}`,
      'x-hub-signature-256': `sha256=${createHmac('sha256', key).update(body).digest('hex')}`,
    },
    payload: body,
    remoteAddress: newIp(),
  });
};
/** The connection's runs, once none is waiting or running. */
const settled = async () => {
  for (let i = 0; i < 200; i++) {
    const runs = (await req('GET', '/admin/v1/integrations/github')).json().runs as { status: string }[];
    if (!runs.some((r) => r.status === 'queued' || r.status === 'running')) return runs as any[];
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('runs did not finish');
};
const pr = (number: number, action: string, sha: string, extra: object = {}) => ({
  action,
  number,
  pull_request: {
    number,
    title: `PR ${number}`,
    head: { sha, ref: `feature-${number}`, repo: { full_name: 'acme/shop' } },
    ...extra,
  },
});

test('signatures follow GitHub’s scheme', () => {
  const sig = `sha256=${createHmac('sha256', 'k').update('{}').digest('hex')}`;
  assert.ok(githubSignatureOk('k', '{}', sig));
  assert.ok(!githubSignatureOk('k', '{} ', sig));
  assert.ok(!githubSignatureOk('k', '{}', 'sha1=00'));
});

test('connect checks the token and repository, and can add the webhook in GitHub', { skip }, async () => {
  let r = await req('GET', '/admin/v1/integrations/github');
  assert.equal(r.json().connected, false);
  r = await req('POST', '/admin/v1/integrations/github', { repo: 'not a repo', token: TOKEN });
  assert.equal(r.statusCode, 400);
  r = await req('POST', '/admin/v1/integrations/github', { repo: 'acme/shop', token: 'ghp_' + 'y'.repeat(36) });
  assert.equal(r.json().code, 'github_token_invalid');
  r = await req('POST', '/admin/v1/integrations/github', { repo: 'acme/shop', token: TOKEN, migrations_dir: '../etc' });
  assert.equal(r.statusCode, 400);
  r = await req('POST', '/admin/v1/integrations/github', {
    repo: 'acme/shop',
    token: TOKEN,
    migrations_dir: 'db/migrations',
    create_webhook: true,
  });
  assert.equal(r.statusCode, 201, r.body);
  const st = r.json();
  assert.equal(st.repo, 'acme/shop');
  assert.equal(st.production_branch, 'main', 'the repository’s default branch');
  assert.equal(st.private, true);
  assert.equal(st.webhook_created, true);
  assert.ok(!JSON.stringify(st).includes(TOKEN));
  assert.equal(hooks.length, 1);
  assert.match(hooks[0].config.url, /\/github\/v1\/webhook$/);
  secret = (await req('GET', '/admin/v1/integrations/github/webhook-secret')).json().secret;
  assert.equal(secret, hooks[0].config.secret);
  r = await send('ping', { zen: 'Keep it logically awesome.' });
  assert.equal(r.statusCode, 200, r.body);
  r = await send('ping', {}, 'wrong');
  assert.equal(r.statusCode, 401);
});

test(
  'a pull request gets a preview branch with its migrations, refreshed on push and deleted on close',
  { skip },
  async () => {
    commits[SHA('a')] = {
      '0001_items.sql': 'CREATE TABLE public.gh_items (id int PRIMARY KEY);',
      '0001_items.down.sql': 'DROP TABLE public.gh_items;',
    };
    let r = await send('pull_request', pr(7, 'opened', SHA('a')));
    assert.equal(r.statusCode, 202, r.body);
    let runs = await settled();
    assert.equal(runs[0].kind, 'preview');
    assert.equal(runs[0].status, 'success', JSON.stringify(runs[0].detail));
    assert.deepEqual(runs[0].detail.applied, ['0001_items.sql']);
    const b = (await s.branches.list()).find((x) => x.name === 'pr-7');
    assert.ok(b, 'the preview branch exists');
    assert.equal(
      (await s.ctx.db.query(`SELECT to_regclass('public.gh_items') AS t`)).rows[0].t,
      null,
      'main is untouched',
    );
    assert.deepEqual(
      statuses.filter((x) => x.sha === SHA('a')).map((x) => `${x.context} ${x.state}`),
      ['bauta/preview pending', 'bauta/preview success'],
    );

    // A new commit on the pull request: only the new migration runs on the branch.
    commits[SHA('b')] = { ...commits[SHA('a')], '0002_tags.sql': 'CREATE TABLE public.gh_tags (id int PRIMARY KEY);' };
    await send('pull_request', pr(7, 'synchronize', SHA('b')));
    runs = await settled();
    assert.deepEqual(runs[0].detail.applied, ['0002_tags.sql']);
    assert.equal(runs[0].detail.created, false);
    // The same delivery twice is handled once.
    const before = runs.length;
    const body = JSON.stringify({ repository: { full_name: 'acme/shop' }, ...pr(7, 'synchronize', SHA('b')) });
    const headers = {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-github-delivery': 'dup-1',
      'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
    };
    await s.app.inject({ method: 'POST', url: '/github/v1/webhook', headers, payload: body, remoteAddress: newIp() });
    r = await s.app.inject({
      method: 'POST',
      url: '/github/v1/webhook',
      headers,
      payload: body,
      remoteAddress: newIp(),
    });
    assert.equal(r.json().duplicate, true);
    assert.equal((await settled()).length, before + 1);

    // An edited migration that was already applied fails the check.
    commits[SHA('d')] = {
      ...commits[SHA('b')],
      '0001_items.sql': 'CREATE TABLE public.gh_items (id bigint PRIMARY KEY);',
    };
    await send('pull_request', pr(7, 'synchronize', SHA('d')));
    runs = await settled();
    assert.equal(runs[0].status, 'failure');
    assert.match(runs[0].detail.error, /modified after it was applied/);
    assert.equal(statuses.at(-1)!.state, 'failure');

    // Forks get no preview branch; closing deletes it.
    r = await send(
      'pull_request',
      pr(8, 'opened', SHA('a'), { head: { sha: SHA('a'), repo: { full_name: 'someone/shop' } } }),
    );
    assert.match(r.json().ignored, /forks/);
    await send('pull_request', pr(7, 'closed', SHA('d'), { merged: true }));
    runs = await settled();
    assert.equal(runs[0].kind, 'cleanup');
    assert.equal(runs[0].detail.deleted, true);
    assert.ok(!(await s.branches.list()).some((x) => x.name === 'pr-7'));
  },
);

test('a push to the production branch deploys its new migrations; other branches are ignored', { skip }, async () => {
  let r = await send('push', { ref: 'refs/heads/feature', after: SHA('b') });
  assert.match(r.json().ignored, /production/);
  r = await send('push', { ref: 'refs/heads/main', after: SHA('b'), head_commit: { message: 'Merge tags\n\nbody' } });
  assert.equal(r.statusCode, 202);
  let runs = await settled();
  assert.equal(runs[0].kind, 'deploy');
  assert.equal(runs[0].status, 'success', JSON.stringify(runs[0].detail));
  assert.equal(runs[0].title, 'Merge tags');
  assert.deepEqual(runs[0].detail.applied, ['0001_items.sql', '0002_tags.sql']);
  assert.equal((await s.ctx.db.query(`SELECT to_regclass('public.gh_tags') AS t`)).rows[0].t, 'gh_tags');
  const recorded = await s.ctx.db.query(
    `SELECT name, applied_by, down_sql IS NOT NULL AS has_down FROM bauta.schema_migrations WHERE source = 'app' ORDER BY name`,
  );
  assert.deepEqual(recorded.rows, [
    { name: '0001_items.sql', applied_by: `github:acme/shop@${SHA('b').slice(0, 7)}`, has_down: true },
    { name: '0002_tags.sql', applied_by: `github:acme/shop@${SHA('b').slice(0, 7)}`, has_down: false },
  ]);
  assert.equal(statuses.at(-1)!.context, 'bauta/deploy');
  assert.equal(statuses.at(-1)!.state, 'success');

  // Deploy now: the production branch's head, already up to date.
  commits[SHA('c')] = commits[SHA('b')];
  r = await req('POST', '/admin/v1/integrations/github/deploy');
  assert.equal(r.statusCode, 202, r.body);
  runs = await settled();
  assert.equal(runs[0].sha, SHA('c'));
  assert.deepEqual(runs[0].detail.applied, []);

  // Deploys off: pushes are acknowledged and ignored.
  await req('PATCH', '/admin/v1/integrations/github', { deploy_on_merge: false });
  r = await send('push', { ref: 'refs/heads/main', after: SHA('c') });
  assert.match(r.json().ignored, /off/);
});

test('the webhook secret rotates (in GitHub too) and disconnecting removes the webhook', { skip }, async () => {
  const old = secret;
  const r = await req('POST', '/admin/v1/integrations/github/webhook-secret');
  assert.equal(r.json().updated_in_github, true);
  secret = r.json().secret;
  assert.notEqual(secret, old);
  assert.equal(hooks[0].config.secret, secret);
  assert.equal((await send('ping', {}, old)).statusCode, 401);
  assert.equal((await send('ping', {})).statusCode, 200);
  const d = await req('DELETE', '/admin/v1/integrations/github');
  assert.deepEqual(d.json(), { disconnected: 'acme/shop', webhook_removed: true });
  assert.equal(hooks.length, 0);
  assert.equal((await send('ping', {})).statusCode, 404);
  const actions = (
    await s.ctx.db.query(`SELECT action FROM bauta.audit_log WHERE action LIKE 'github.%' ORDER BY id`)
  ).rows.map((x) => x.action);
  assert.deepEqual(actions, [
    'github.connect',
    'github.webhook_secret_viewed',
    'github.deploy',
    'github.update',
    'github.webhook_secret_rotated',
    'github.disconnect',
  ]);
});
