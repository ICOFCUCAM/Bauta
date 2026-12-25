import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/**
 * The organisation (transformation plan, phase D1): one project signs its members in to another
 * through OpenID Connect. Both servers are real; the second one talks to the first over HTTP.
 */
let org: Server;
let project: Server;
let orgService: string;
let projectService: string;
let orgUrl: string;
const PASSWORD = 'Organisation-Passphrase-42';

const call = (s: Server, method: string, url: string, key?: string, payload?: object) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: key ? { apikey: key } : {}, remoteAddress: newIp() });
const json = (r: { body: string }) => JSON.parse(r.body);

async function join(s: Server, service: string, email: string, role: string) {
  const inv = await call(s, 'POST', '/admin/v1/members', service, { email, role });
  assert.equal(inv.statusCode, 201, inv.body);
  const token = new URL(json(inv).invite_url).hash.split('token=')[1];
  await call(s, 'POST', '/admin/v1/invites/accept', undefined, {
    token,
    name: email.split('@')[0],
    password: PASSWORD,
  });
  return json(await call(s, 'POST', '/admin/v1/session', undefined, { email, password: PASSWORD }))
    .access_token as string;
}

before(async () => {
  org = await freshServer('bauta_test_org_home');
  await org.app.listen({ port: 0, host: '127.0.0.1' });
  orgUrl = `http://127.0.0.1:${(org.app.server.address() as AddressInfo).port}`;
  org.ctx.cfg.auth.externalUrl = orgUrl;
  orgService = await org.ctx.jwt.serviceKey;
  project = await freshServer('bauta_test_org_project');
  project.ctx.cfg.auth.externalUrl = 'http://127.0.0.1:9';
  projectService = await project.ctx.jwt.serviceKey;
});

after(async () => {
  await project?.close();
  await org?.close();
});

/** Sign in to the project through the organisation, as the given organisation member. */
async function signInThroughOrg(session: string) {
  const start = await call(project, 'GET', '/admin/v1/session/sso');
  assert.equal(start.statusCode, 302, start.body);
  const authorize = String(start.headers.location);
  assert.ok(authorize.startsWith(`${orgUrl}/org/v1/authorize?`));
  const toStudio = await fetch(authorize, { redirect: 'manual' });
  assert.equal(toStudio.status, 302);
  const request = new URL(toStudio.headers.get('location')!).hash.split('request=')[1];
  const info = await call(org, 'GET', `/admin/v1/org/requests/${request}`, session);
  assert.equal(info.statusCode, 200, info.body);
  const decided = await call(org, 'POST', `/admin/v1/org/requests/${request}/approve`, session);
  assert.equal(decided.statusCode, 200, decided.body);
  const back = new URL(json(decided).redirect);
  return { info: json(info), back };
}

test('a member of the organisation signs in to another project with their organisation account', async () => {
  // Nothing is offered until the organisation has a project.
  assert.equal((await fetch(`${orgUrl}/org/v1/.well-known/openid-configuration`)).status, 404);
  const added = await call(org, 'POST', '/admin/v1/org/projects', orgService, {
    name: 'Shop',
    url: 'http://127.0.0.1:9',
  });
  assert.equal(added.statusCode, 201, added.body);
  const reg = json(added);
  assert.equal(reg.redirect_uri, 'http://127.0.0.1:9/admin/v1/session/sso/callback');
  assert.equal(reg.settings.ADMIN_SSO_ISSUER, `${orgUrl}/org/v1`);
  // The other project points its member single sign-on at the organisation.
  project.ctx.cfg.adminSso = {
    issuer: reg.settings.ADMIN_SSO_ISSUER,
    samlMetadata: null,
    clientId: reg.client_id,
    secret: reg.client_secret,
    domains: ['*'],
    defaultRole: 'developer',
    label: 'Organisation account',
  };

  const ada = await join(org, orgService, 'ada@example.org', 'admin');
  const { info, back } = await signInThroughOrg(ada);
  assert.equal(info.project.name, 'Shop');
  assert.equal(info.allowed, true);
  assert.ok(back.searchParams.get('code'));

  const cb = await call(project, 'GET', `${back.pathname}${back.search}`);
  assert.equal(cb.statusCode, 302);
  const studio = String(cb.headers.location);
  assert.match(studio, /#\/sso\?code=/, studio);
  const code = studio.split('code=')[1];
  const ex = await call(project, 'POST', '/admin/v1/session/sso/exchange', undefined, { code });
  assert.equal(ex.statusCode, 200, ex.body);
  const me = json(await call(project, 'GET', '/admin/v1/me', json(ex).access_token));
  // The project gives its own role: its default for people new to it, not the organisation's admin.
  assert.equal(me.member.email, 'ada@example.org');
  assert.equal(me.member.role, 'developer');

  // The code was used once: a replay of the callback fails.
  const replay = await call(project, 'GET', `${back.pathname}${back.search}`);
  assert.match(String(replay.headers.location), /#\/signin\?error=/);
  // Each project keeps its own audit log.
  assert.equal(
    (await org.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.audit_log WHERE action = 'org.sign_in'`)).rows[0].n,
    1,
  );
  assert.equal(
    (await project.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.audit_log WHERE action = 'member.join'`)).rows[0]
      .n >= 1,
    true,
  );
});

test('only registered addresses, only allowed roles, and a removed project can no longer sign in', async () => {
  const list = json(await call(org, 'GET', '/admin/v1/org/projects', orgService));
  const p = list.projects[0];
  const bad = await fetch(
    `${orgUrl}/org/v1/authorize?response_type=code&client_id=${p.client_id}&redirect_uri=https://evil.example/cb&state=x&scope=openid&code_challenge=${'a'.repeat(43)}&code_challenge_method=S256`,
    { redirect: 'manual' },
  );
  assert.equal(bad.status, 400);

  // A project open only to the organisation's admins refuses a developer.
  await org.ctx.db.query(`UPDATE bauta.org_projects SET roles = '{admin,owner}'`);
  const dev = await join(org, orgService, 'dev@example.org', 'developer');
  const { info, back } = await signInThroughOrg(dev);
  assert.equal(info.allowed, false);
  assert.equal(back.searchParams.get('error'), 'access_denied');

  // Someone without a session in the organisation's Studio can't approve.
  const start = await call(project, 'GET', '/admin/v1/session/sso');
  const toStudio = await fetch(String(start.headers.location), { redirect: 'manual' });
  const request = new URL(toStudio.headers.get('location')!).hash.split('request=')[1];
  assert.equal((await call(org, 'POST', `/admin/v1/org/requests/${request}/approve`)).statusCode, 401);

  assert.equal((await call(org, 'DELETE', `/admin/v1/org/projects/${p.id}`, orgService)).statusCode, 204);
  assert.equal((await fetch(`${orgUrl}/org/v1/.well-known/openid-configuration`)).status, 404);
  // Tokens for the organisation are refused without the right permission.
  assert.equal(
    (await call(org, 'POST', '/admin/v1/org/projects', dev, { name: 'X', url: 'https://x.example' })).statusCode,
    403,
  );
  void projectService;
});
