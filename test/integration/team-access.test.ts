import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from '../../src/server.js';
import type { Mailer } from '../../src/auth/mailer.js';
import { login } from '../../src/cli/login.js';
import { FakeIdp } from './fake-idp.js';
import { freshServer, newIp } from './helpers.js';

/**
 * Team access (batch 9 theme 6): two-factor, session limits and member single sign-on as live
 * settings; one's own profile, email address and activity; OAuth apps; `bauta login`; the audit
 * log as a drain source; saved assistant conversations.
 */
let s: Server;
let service: string;
let idp: FakeIdp;
let sink: HttpServer;
let sinkUrl = '';
const shipped: string[] = [];
const PASSWORD = 'Team-Access-Passphrase-42';

before(async () => {
  s = await freshServer('bauta_test_team_access', {
    LOG_DRAIN_SETTLE_SECONDS: '0',
    WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true',
  });
  service = await s.ctx.jwt.serviceKey;
  idp = await new FakeIdp().start();
  sink = createHttp((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      shipped.push(body);
      res.end('ok');
    });
  });
  await new Promise<void>((r) => sink.listen(0, '127.0.0.1', r));
  sinkUrl = `http://127.0.0.1:${(sink.address() as AddressInfo).port}/ingest`;
});

after(async () => {
  await idp?.stop?.();
  sink?.close();
  await s?.close();
});

const call = (method: string, url: string, key?: string, payload?: object, ip = newIp()) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: key ? { apikey: key } : {}, remoteAddress: ip });
const json = (r: { body: string }) => JSON.parse(r.body);
const outbox = () => (s.ctx.auth.mailer as Mailer & { outbox: { to: string; subject: string; text: string }[] }).outbox;

async function join(email: string, role: string) {
  const inv = await call('POST', '/admin/v1/members', service, { email, role });
  assert.equal(inv.statusCode, 201, inv.body);
  const token = new URL(json(inv).invite_url).hash.split('token=')[1];
  const acc = await call('POST', '/admin/v1/invites/accept', undefined, {
    token,
    name: email.split('@')[0],
    password: PASSWORD,
  });
  assert.equal(acc.statusCode, 200, acc.body);
  return { id: json(inv).id as string, session: await signIn(email) };
}
async function signIn(email: string, password = PASSWORD) {
  const r = await call('POST', '/admin/v1/session', undefined, { email, password });
  assert.equal(r.statusCode, 200, r.body);
  return json(r).access_token as string;
}

test('team access settings: session limits apply live, SSO is set up and checked from Studio', async () => {
  const patch = (values: object) => call('PATCH', '/admin/v1/settings', service, { values });
  const ok = await patch({ ADMIN_SESSION_HOURS: 8, ADMIN_SESSION_IDLE_MINUTES: 30, ADMIN_REQUIRE_MFA: false });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(s.ctx.cfg.adminSessionHours, 8);
  assert.equal(s.ctx.cfg.adminSessionIdleMinutes, 30);
  assert.deepEqual(json(await call('GET', '/admin/v1/me', service)).session_policy, { hours: 8, idle_minutes: 30 });
  assert.equal((await patch({ ADMIN_SESSION_IDLE_MINUTES: 1 })).statusCode, 400, 'below the minimum');

  // A new sign-in lasts the configured hours.
  const { id } = await join('lena@example.com', 'developer');
  const exp = await s.ctx.db.query(
    `SELECT extract(epoch FROM expires_at - created_at)::int AS secs FROM bauta.admin_sessions
      WHERE member_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [id],
  );
  assert.ok(Math.abs(exp.rows[0].secs - 8 * 3600) < 60, String(exp.rows[0].secs));

  // Single sign-on: incomplete settings are refused, a complete set turns it on.
  const issuer = `${idp.base}/acme`;
  assert.equal((await patch({ ADMIN_SSO_ISSUER: issuer })).statusCode, 422);
  const sso = await patch({
    ADMIN_SSO_ISSUER: issuer,
    ADMIN_SSO_CLIENT_ID: 'bauta-studio',
    ADMIN_SSO_SECRET: 'sso-client-secret',
    ADMIN_SSO_DOMAINS: ['example.com'],
    ADMIN_SSO_DEFAULT_ROLE: 'read_only',
    ADMIN_SSO_LABEL: 'Acme login',
  });
  assert.equal(sso.statusCode, 200, sso.body);
  assert.equal(s.ctx.cfg.adminSso?.issuer, issuer);
  assert.deepEqual(json(await call('GET', '/admin/v1/session/options')).sso, {
    label: 'Acme login',
    domains: ['example.com'],
  });
  const start = await call('GET', '/admin/v1/session/sso');
  assert.equal(start.statusCode, 302);
  assert.ok(String(start.headers.location).startsWith(`${issuer}/authorize?`));

  // The check: the provider in use, another one, an unreachable one, a non-https one.
  const t1 = json(await call('POST', '/admin/v1/settings/test-sso', service, {}));
  assert.equal(t1.ok, true);
  assert.equal(t1.token_endpoint, `${issuer}/token`);
  assert.match(t1.redirect_url, /\/admin\/v1\/session\/sso\/callback$/);
  const t2 = json(await call('POST', '/admin/v1/settings/test-sso', service, { issuer: 'http://127.0.0.1:1/nobody' }));
  assert.equal(t2.ok, false);
  assert.ok(t2.error);
  assert.equal(
    (await call('POST', '/admin/v1/settings/test-sso', service, { issuer: 'http://login.example.com' })).statusCode,
    400,
  );
  // A developer can read settings but not run the check (it fetches a URL).
  const dev = await signIn('lena@example.com');
  assert.equal((await call('POST', '/admin/v1/settings/test-sso', dev, {})).statusCode, 403);

  const off = await patch({
    ADMIN_SSO_ISSUER: null,
    ADMIN_SSO_CLIENT_ID: null,
    ADMIN_SSO_SECRET: null,
    ADMIN_SSO_DOMAINS: null,
    ADMIN_SSO_DEFAULT_ROLE: null,
    ADMIN_SSO_LABEL: null,
  });
  assert.equal(off.statusCode, 200, off.body);
  assert.equal(s.ctx.cfg.adminSso, null);
  await patch({ ADMIN_SESSION_HOURS: null, ADMIN_SESSION_IDLE_MINUTES: null });
});

test('a member renames themselves, changes their email with a link, and reads their own activity', async () => {
  const { session } = await join('pat@example.com', 'developer');
  await join('taken@example.com', 'read_only');
  const renamed = await call('PATCH', '/admin/v1/me', session, { name: 'Pat Quill' });
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.equal(json(renamed).name, 'Pat Quill');
  assert.equal(json(await call('GET', '/admin/v1/me', session)).name, 'Pat Quill');
  assert.equal((await call('PATCH', '/admin/v1/me', service, { name: 'x' })).statusCode, 403, 'members only');

  const ask = (body: object) => call('POST', '/admin/v1/me/email', session, body);
  assert.equal((await ask({ email: 'pat@new.example', password: 'wrong-password-123' })).statusCode, 400);
  assert.equal((await ask({ email: 'taken@example.com', password: PASSWORD })).statusCode, 409);
  assert.equal((await ask({ email: 'pat@example.com', password: PASSWORD })).statusCode, 400);
  const sent = await ask({ email: 'Pat@New.Example', password: PASSWORD });
  assert.equal(sent.statusCode, 202, sent.body);
  assert.equal(json(sent).pending_email, 'pat@new.example');
  const confirm = outbox().find((m) => m.to === 'pat@new.example');
  assert.ok(confirm, 'a link goes to the new address');
  assert.ok(
    outbox().some((m) => m.to === 'pat@example.com' && m.text.includes('pat@new.example')),
    'the old one is told',
  );
  const token = /email-change\?token=(stp_eml_[\w-]+)/.exec(confirm.text)![1];
  // Nothing changes until the link is used.
  assert.equal(json(await call('GET', '/admin/v1/me', session)).member.email, 'pat@example.com');

  assert.equal(
    (await call('POST', '/admin/v1/session/email-change', undefined, { token: 'stp_eml_bad' })).statusCode,
    400,
  );
  const done = await call('POST', '/admin/v1/session/email-change', undefined, { token });
  assert.equal(done.statusCode, 200, done.body);
  assert.equal(json(done).email, 'pat@new.example');
  assert.equal((await call('POST', '/admin/v1/session/email-change', undefined, { token })).statusCode, 400, 'once');
  assert.equal((await call('GET', '/admin/v1/me', session)).statusCode, 401, 'sessions end');
  const fresh = await signIn('pat@new.example');

  // Own activity: everything done as this member, before and after the change, newest first.
  const mine = json(await call('GET', '/admin/v1/me/audit', fresh));
  assert.equal(mine.actor, 'member:pat@new.example');
  const actions = mine.entries.map((e: { action: string }) => e.action);
  assert.ok(actions.includes('member.email_changed'), actions.join());
  assert.ok(actions.includes('member.profile_updated'), 'entries under the old address too');
  assert.ok(actions.includes('member.email_change_requested'));
  assert.ok(Number(mine.entries[0].id) > Number(mine.entries[mine.entries.length - 1].id));
  // Nobody else's entries.
  assert.ok(mine.entries.every((e: { actor: string }) => /^member:pat@/.test(e.actor)));
  const page = json(await call('GET', '/admin/v1/me/audit?limit=1', fresh));
  assert.equal(page.entries.length, 1);
  assert.ok(page.next);
  const filtered = json(await call('GET', '/admin/v1/me/audit?action=member.profile', fresh));
  assert.deepEqual(
    filtered.entries.map((e: { action: string }) => e.action),
    ['member.profile_updated'],
  );
});

test('OAuth apps: registered with a secret and permissions, approved by a member, narrowed and deleted', async () => {
  const create = (body: object) => call('POST', '/admin/v1/oauth-apps', service, body);
  assert.equal(
    (await create({ name: 'x', redirect_uris: ['https://a.example/cb'], scopes: ['nope'] })).statusCode,
    400,
  );
  assert.equal(
    (await create({ name: 'x', redirect_uris: ['http://a.example/cb'], scopes: ['project:read'] })).statusCode,
    400,
  );
  const made = await create({
    name: 'Ops dashboard',
    description: 'Internal status board',
    redirect_uris: ['https://ops.example.com/cb'],
    scopes: ['project:read', 'logs:read'],
  });
  assert.equal(made.statusCode, 201, made.body);
  const appInfo = json(made);
  assert.match(appInfo.client_secret, /^stp_cs_/);
  assert.match(appInfo.client_id, /^app_/);
  const listed = json(await call('GET', '/admin/v1/oauth-apps', service));
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].client_secret, undefined, 'the secret is shown once');
  assert.ok(listed.items[0].confidential);
  // Members without access:manage can't see or register apps.
  const { session: dev } = await join('ari@example.com', 'developer');
  assert.equal((await call('GET', '/admin/v1/oauth-apps', dev)).statusCode, 403);

  const verifier = randomBytes(32).toString('base64url');
  const authorize = (scope: string) =>
    call(
      'GET',
      `/admin/v1/oauth/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: appInfo.client_id,
        redirect_uri: 'https://ops.example.com/cb',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        state: 's1',
        scope,
      })}`,
    );
  const tooMuch = new URL(String((await authorize('project:read sql:write')).headers.location));
  assert.equal(tooMuch.searchParams.get('error'), 'invalid_scope');
  const consent = new URL(String((await authorize('project:read logs:read')).headers.location));
  const request = decodeURIComponent(consent.hash.split('request=')[1]);
  const info = json(await call('GET', `/admin/v1/me/mcp-authorize?request=${encodeURIComponent(request)}`, dev));
  assert.equal(info.client.kind, 'app');
  assert.deepEqual(info.permissions.full.sort(), ['logs:read', 'project:read']);
  const back = new URL(
    json(await call('POST', '/admin/v1/me/mcp-authorize', dev, { request, approve: true })).redirect,
  );
  const code = back.searchParams.get('code')!;

  const tok = (form: Record<string, string>, auth?: string) =>
    s.app.inject({
      method: 'POST',
      url: '/admin/v1/oauth/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...(auth && { authorization: auth }) },
      payload: new URLSearchParams(form).toString(),
      remoteAddress: newIp(),
    });
  const exchange = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: 'https://ops.example.com/cb',
    code_verifier: verifier,
  };
  const noSecret = await tok({ ...exchange, client_id: appInfo.client_id });
  assert.equal(noSecret.statusCode, 401);
  assert.equal(json(noSecret).error, 'invalid_client');
  const basic = (secret: string) => `Basic ${Buffer.from(`${appInfo.client_id}:${secret}`).toString('base64')}`;
  const t = await tok(exchange, basic(appInfo.client_secret));
  assert.equal(t.statusCode, 200, t.body);
  const tokens = json(t);
  assert.deepEqual(tokens.scope.split(' ').sort(), ['logs:read', 'project:read']);
  const bearer = (url: string) =>
    s.app.inject({
      method: 'GET',
      url,
      headers: { authorization: `Bearer ${tokens.access_token}` },
      remoteAddress: newIp(),
    });
  assert.equal((await bearer('/admin/v1/overview')).statusCode, 200);
  assert.equal((await bearer('/admin/v1/logs')).statusCode, 200);
  assert.equal((await bearer('/admin/v1/database/connections')).statusCode, 403, 'not what the app asked for');
  // The member's connected apps list it.
  const mine = json(await call('GET', '/admin/v1/me/mcp-connections', dev)).items;
  assert.ok(mine.some((c: { app: string; kind: string }) => c.app === 'Ops dashboard' && c.kind === 'app'));

  // Narrowing the app's permissions applies to the live token at once.
  const narrowed = await call('PATCH', `/admin/v1/oauth-apps/${appInfo.id}`, service, { scopes: ['project:read'] });
  assert.equal(narrowed.statusCode, 200, narrowed.body);
  assert.equal((await bearer('/admin/v1/logs')).statusCode, 403);
  assert.equal((await bearer('/admin/v1/overview')).statusCode, 200);

  // A new secret: the old one stops working; refresh works with the new one and keeps the narrowing.
  const rotated = json(await call('POST', `/admin/v1/oauth-apps/${appInfo.id}/secret`, service, {}));
  assert.notEqual(rotated.client_secret, appInfo.client_secret);
  const refresh = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token };
  assert.equal((await tok(refresh, basic(appInfo.client_secret))).statusCode, 401);
  const r2 = await tok(refresh, basic(rotated.client_secret));
  assert.equal(r2.statusCode, 200, r2.body);
  assert.equal(json(r2).scope, 'project:read');

  // Deleting the app ends every connection.
  assert.equal((await call('DELETE', `/admin/v1/oauth-apps/${appInfo.id}`, service)).statusCode, 204);
  const after = await s.app.inject({
    method: 'GET',
    url: '/admin/v1/overview',
    headers: { authorization: `Bearer ${json(r2).access_token}` },
    remoteAddress: newIp(),
  });
  assert.equal(after.statusCode, 401);
  assert.equal(json(await call('GET', '/admin/v1/oauth-apps', service)).items.length, 0);
});

test('bauta login: a code approved in Studio gives the CLI a scoped token once; denial and polling rules', async () => {
  const { session: dev } = await join('cli@example.com', 'developer');
  const device = async () => {
    const r = await call('POST', '/admin/v1/cli/device', undefined, { client_name: 'CLI on laptop' });
    assert.equal(r.statusCode, 201, r.body);
    return json(r) as { device_code: string; user_code: string; verification_uri_complete: string; interval: number };
  };
  const poll = (device_code: string) => call('POST', '/admin/v1/cli/device/token', undefined, { device_code });

  const d = await device();
  assert.match(d.user_code, /^[A-Z]{4}-[A-Z]{4}$/);
  assert.match(d.verification_uri_complete, /#\/cli-login\?code=/);
  assert.equal(json(await poll(d.device_code)).error, 'authorization_pending');
  assert.equal(json(await poll(d.device_code)).error, 'slow_down', 'polling too fast');

  // Studio: the code can be typed loosely; only a signed-in member approves; never more than the role.
  const loose = d.user_code.toLowerCase().replace('-', ' ');
  const info = json(await call('GET', `/admin/v1/me/cli-device?code=${encodeURIComponent(loose)}`, dev));
  assert.equal(info.client_name, 'CLI on laptop');
  assert.ok(info.permissions.includes('sql:read'));
  assert.equal((await call('GET', `/admin/v1/me/cli-device?code=${d.user_code}`, service)).statusCode, 403);
  const escalate = await call('POST', '/admin/v1/me/cli-device', dev, {
    code: d.user_code,
    approve: true,
    scopes: ['access:manage'],
  });
  assert.equal(escalate.statusCode, 403);
  const ok = await call('POST', '/admin/v1/me/cli-device', dev, {
    code: d.user_code,
    approve: true,
    scopes: ['project:read', 'sql:read'],
    days: 7,
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(
    (await call('POST', '/admin/v1/me/cli-device', dev, { code: d.user_code, approve: true })).statusCode,
    404,
    'decided once',
  );
  await s.ctx.db.query(`UPDATE bauta.cli_device_codes SET polled_at = now() - interval '1 minute'`);
  const got = await poll(d.device_code);
  assert.equal(got.statusCode, 200, got.body);
  const token = json(got);
  assert.match(token.access_token, /^stp_pat_/);
  assert.equal(token.member, 'cli@example.com');
  const me = json(await call('GET', '/admin/v1/me', token.access_token));
  assert.deepEqual(me.permissions, ['project:read', 'sql:read']);
  assert.equal(json(await poll(d.device_code)).error, 'expired_token', 'collected once');

  // Denied.
  const d2 = await device();
  await call('POST', '/admin/v1/me/cli-device', dev, { code: d2.user_code, approve: false });
  await s.ctx.db.query(`UPDATE bauta.cli_device_codes SET polled_at = NULL`);
  assert.equal(json(await poll(d2.device_code)).error, 'access_denied');

  // The CLI command end to end: it shows the code, polls, and saves the token for the URL.
  const dir = await mkdtemp(path.join(tmpdir(), 'bauta-login-'));
  process.env.BAUTA_CONFIG_DIR = dir;
  try {
    const lines: string[] = [];
    const io = { out: (m: string) => lines.push(m), err: (m: string) => lines.push(m) };
    const viaApp: typeof fetch = async (input, init) => {
      const u = new URL(String(input));
      const r = await s.app.inject({
        method: (init?.method ?? 'GET') as 'POST',
        url: u.pathname + u.search,
        headers: { 'content-type': 'application/json' },
        payload: init?.body as string,
        remoteAddress: '10.9.9.9',
      });
      return new Response(r.body, { status: r.statusCode, headers: { 'content-type': 'application/json' } });
    };
    let approved = false;
    const result = await login(io as never, 'http://bauta.test/', {
      name: 'test runner',
      fetch: viaApp,
      sleep: async () => {
        if (approved) return;
        approved = true;
        const code = /code (?:\S*?)([A-Z]{4}-[A-Z]{4})/.exec(lines.join('\n'))![1];
        const r = await call('POST', '/admin/v1/me/cli-device', dev, { code, approve: true, scopes: ['project:read'] });
        assert.equal(r.statusCode, 200, r.body);
      },
    });
    assert.equal(result.member, 'cli@example.com');
    const saved = JSON.parse(await readFile(path.join(dir, 'credentials.json'), 'utf8'));
    assert.equal(saved['http://bauta.test'].token, result.token);
    assert.ok(lines.some((l) => l.includes('Signed in to http://bauta.test')));
  } finally {
    delete process.env.BAUTA_CONFIG_DIR;
    await rm(dir, { recursive: true, force: true });
  }
  const audit = await s.ctx.db.query(`SELECT action FROM bauta.audit_log WHERE action LIKE 'cli.%' ORDER BY id`);
  assert.deepEqual(
    audit.rows.map((r) => r.action),
    ['cli.login_approved', 'cli.login_denied', 'cli.login_approved'],
  );
});

test('the audit log ships to a log drain, filtered by action; it needs audit:read', async () => {
  const limited = json(
    await call('POST', '/admin/v1/tokens', service, { name: 'alerts-only', scopes: ['metrics:read', 'alerts:write'] }),
  ).token as string;
  const body = { name: 'siem', kind: 'http', source: 'audit', actions: ['member.'], config: { url: sinkUrl } };
  const refused = await call('POST', '/admin/v1/log-drains', limited, body);
  assert.equal(refused.statusCode, 403, refused.body);
  assert.equal(
    (await call('POST', '/admin/v1/log-drains', service, { ...body, source: 'everything' })).statusCode,
    400,
  );
  const made = await call('POST', '/admin/v1/log-drains', service, body);
  assert.equal(made.statusCode, 200, made.body);
  assert.equal(json(made).source, 'audit');

  // Two audited actions; only the member. one matches.
  await call('PATCH', '/admin/v1/settings', service, { values: { PROJECT_NAME: 'Drained' } });
  const { session } = await join('drain@example.com', 'read_only');
  await call('PATCH', '/admin/v1/me', session, { name: 'Drain Person' });
  shipped.length = 0;
  await s.drains.shipAll();
  const lines = shipped
    .join('')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  assert.ok(lines.length >= 1, 'something was shipped');
  assert.ok(
    lines.every((l) => l.service === 'audit' && String(l.event).startsWith('member.')),
    JSON.stringify(lines),
  );
  const profile = lines.find((l) => l.event === 'member.profile_updated');
  assert.ok(profile);
  assert.equal(profile.data.actor, 'member:drain@example.com');
  // Nothing is sent twice.
  shipped.length = 0;
  await s.drains.shipAll();
  assert.equal(shipped.join('').trim(), '');
  const list = json(await call('GET', '/admin/v1/log-drains', service));
  assert.equal(list.find((d: { name: string }) => d.name === 'siem').behind, 0);
  await call('PATCH', '/admin/v1/settings', service, { values: { PROJECT_NAME: null } });
});

test('assistant conversations are saved per person and reopened by id', async () => {
  const id = '6d0f1f5e-9c43-4b8e-8a43-2f0b1d7e8a01';
  const messages = [
    { role: 'user', content: 'Which tables have no primary key?' },
    { role: 'assistant', content: 'All tables have one.', proposals: [], tools: [{ name: 'list_tables' }] },
  ];
  const put = await call('PUT', `/admin/v1/ai/chats/${id}`, service, { mode: 'assistant', messages });
  assert.equal(put.statusCode, 200, put.body);
  assert.equal(json(put).title, 'Which tables have no primary key?');
  assert.equal((await call('PUT', `/admin/v1/ai/chats/${id}`, service, { mode: 'nope', messages })).statusCode, 400);
  assert.equal((await call('PUT', '/admin/v1/ai/chats/not-a-uuid', service, { messages })).statusCode, 404);
  const list = json(await call('GET', '/admin/v1/ai/chats', service)).items;
  assert.equal(list.length, 1);
  assert.equal(list[0].messages, 2);
  const one = json(await call('GET', `/admin/v1/ai/chats/${id}`, service));
  assert.equal(one.messages[1].tools[0].name, 'list_tables');

  // Someone else can neither see nor overwrite it.
  const { session } = await join('chat@example.com', 'developer');
  assert.equal(json(await call('GET', '/admin/v1/ai/chats', session)).items.length, 0);
  assert.equal((await call('GET', `/admin/v1/ai/chats/${id}`, session)).statusCode, 404);
  assert.equal(
    (await call('PUT', `/admin/v1/ai/chats/${id}`, session, { mode: 'assistant', messages: [] })).statusCode,
    404,
  );
  // Without sql:read there is no assistant.
  const { session: billing } = await join('money@example.com', 'billing');
  assert.equal((await call('GET', '/admin/v1/ai/chats', billing)).statusCode, 403);

  assert.equal((await call('DELETE', `/admin/v1/ai/chats/${id}`, service)).statusCode, 204);
  assert.equal((await call('GET', `/admin/v1/ai/chats/${id}`, service)).statusCode, 404);
});
