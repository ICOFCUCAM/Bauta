import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from '../../src/server.js';
import { signStandard } from '../../src/admin/project-webhooks.js';
import { freshServer, newIp } from './helpers.js';

/** API and access (gap batch 7): API keys, project event webhooks, audit log search and export. */
let s: Server;
let service: string;
let receiver: HttpServer;
let receiverUrl = '';
const received: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];
let receiverStatus = 200;

before(async () => {
  receiver = createHttp((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      received.push({ headers: req.headers, body: b });
      res.statusCode = receiverStatus;
      res.end('ok');
    });
  });
  await new Promise<void>((ok) => receiver.listen(0, '127.0.0.1', ok));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
  s = await freshServer('bauta_test_api_access', { WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true' });
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.notes (id serial PRIMARY KEY, body text);
    INSERT INTO public.notes (body) VALUES ('hello');
    ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
    CREATE POLICY anyone_reads ON public.notes FOR SELECT TO anon USING (true);
    CREATE POLICY users_read ON public.notes FOR SELECT TO authenticated USING (true);
    GRANT SELECT ON public.notes TO anon, authenticated;
  `);
  await s.ctx.schema.load();
});

after(async () => {
  s.ctx.cfg.apiKeys.legacyEnabled = true;
  await s?.close();
  receiver.close();
  delete process.env.WEBHOOK_ALLOW_PRIVATE_NETWORKS;
});

const call = (
  method: string,
  url: string,
  key?: string,
  payload?: object,
  headers: Record<string, string> = {},
  ip = newIp(),
) =>
  s.app.inject({
    method: method as 'GET',
    url,
    payload,
    headers: { ...(key ? { apikey: key } : {}), ...headers },
    remoteAddress: ip,
  });
const json = (r: { body: string }) => JSON.parse(r.body);

test('API keys: a default publishable key, secret keys shown once, revocation, browser refusal', async () => {
  const list = json(await call('GET', '/admin/v1/api-keys', service));
  const def = list.items.find((k: { name: string }) => k.name === 'default');
  assert.equal(def.kind, 'publishable');
  assert.match(def.value, /^bauta_publishable_[A-Za-z0-9_-]{43}$/);
  assert.equal(list.legacy_enabled, true);

  // The publishable key acts as anon: RLS applies.
  const anonRead = await call('GET', '/rest/v1/notes', def.value);
  assert.equal(anonRead.statusCode, 200, anonRead.body);
  assert.equal(json(anonRead).length, 1);
  assert.notEqual((await call('POST', '/rest/v1/notes', def.value, { body: 'x' })).statusCode, 201);

  const created = await call('POST', '/admin/v1/api-keys', service, { kind: 'secret', name: 'backend' });
  assert.equal(created.statusCode, 201, created.body);
  const secret = json(created).secret as string;
  assert.match(secret, /^bauta_secret_/);
  assert.equal(json(created).value, null);
  // Never shown again.
  const again = json(await call('GET', '/admin/v1/api-keys', service)).items.find(
    (k: { name: string }) => k.name === 'backend',
  );
  assert.equal(again.value, null);
  assert.equal(again.prefix, secret.slice(0, 'bauta_secret_'.length + 4));

  // A secret key acts as service_role: it can write, and use the admin API.
  assert.equal((await call('POST', '/rest/v1/notes', secret, { body: 'from server' })).statusCode, 201);
  assert.equal((await call('GET', '/admin/v1/api-keys', secret)).statusCode, 200);
  // ...but not from a browser page on another site.
  const browser = await call('GET', '/rest/v1/notes', secret, undefined, { origin: 'https://evil.example' });
  assert.equal(browser.statusCode, 401);
  assert.equal(json(browser).code, 'secret_key_in_browser');

  // Invalid names and kinds.
  assert.equal(
    (await call('POST', '/admin/v1/api-keys', service, { kind: 'secret', name: 'Bad Name' })).statusCode,
    400,
  );
  assert.equal((await call('POST', '/admin/v1/api-keys', service, { kind: 'root', name: 'x' })).statusCode, 400);

  // Revoked: refused at once; last_used_at was recorded.
  const revoked = await call('DELETE', `/admin/v1/api-keys/${json(created).id}`, service);
  assert.equal(revoked.statusCode, 200);
  assert.ok(json(revoked).revoked_at);
  const after = await call('GET', '/rest/v1/notes', secret);
  assert.equal(after.statusCode, 401);
  assert.equal(json(after).code, 'invalid_api_key');
  const row = await s.ctx.db.query(`SELECT last_used_at FROM bauta.api_keys WHERE name = 'backend'`);
  assert.ok(row.rows[0].last_used_at);
  // A made-up key with the right shape.
  assert.equal((await call('GET', '/rest/v1/notes', `bauta_publishable_${'A'.repeat(43)}`)).statusCode, 401);

  const actions = (await s.ctx.db.query(`SELECT action FROM bauta.audit_log WHERE action LIKE 'api_key.%'`)).rows;
  // The browser sighting marked the key leaked (once), in the background.
  const names = actions.map((r) => r.action).sort();
  assert.deepEqual(
    names.filter((a) => a !== 'api_key.leaked'),
    ['api_key.create', 'api_key.revoke'],
  );
  assert.ok(names.filter((a) => a === 'api_key.leaked').length <= 1);
});

test('API keys: legacy JWT keys can be turned off; the new and internal keys keep working', async () => {
  const anon = await s.ctx.jwt.anonKey;
  assert.equal((await call('GET', '/rest/v1/notes', anon)).statusCode, 200);
  s.ctx.cfg.apiKeys.legacyEnabled = false;
  try {
    const r = await call('GET', '/rest/v1/notes', anon);
    assert.equal(r.statusCode, 401);
    assert.equal(json(r).code, 'legacy_api_keys_disabled');
    assert.equal((await call('GET', '/admin/v1/keys', service)).statusCode, 401);
    // The internal keys still work, and /admin/v1/keys points apps at the publishable key.
    const internalSecret = s.ctx.apiKeys!.internal.secret;
    const keys = json(await call('GET', '/admin/v1/keys', internalSecret));
    assert.equal(keys.anon_key, null);
    assert.match(keys.publishable_key, /^bauta_publishable_/);
    // A signed-in user's JWT is not a legacy key and keeps working.
    const user = await s.ctx.jwt.signClaims({ sub: '00000000-0000-4000-8000-000000000001', role: 'authenticated' });
    assert.equal(
      (await call('GET', '/rest/v1/notes', undefined, undefined, { authorization: `Bearer ${user}` })).statusCode,
      200,
    );
  } finally {
    s.ctx.cfg.apiKeys.legacyEnabled = true;
  }
});

test('project webhooks: audited actions are delivered, signed, filtered by pattern, retried', async () => {
  received.length = 0;
  const bad = await call('POST', '/admin/v1/project-webhooks', service, {
    name: 'x',
    url: receiverUrl,
    events: ['Bad Event'],
  });
  assert.equal(bad.statusCode, 400);
  const c = await call('POST', '/admin/v1/project-webhooks', service, {
    name: 'Security feed',
    url: receiverUrl,
    events: ['api_key.*'],
  });
  assert.equal(c.statusCode, 201, c.body);
  const hook = json(c);
  assert.match(hook.secret, /^whsec_/);

  // A ping reaches the receiver at once.
  const ping = json(await call('POST', `/admin/v1/project-webhooks/${hook.id}/test`, service));
  assert.equal(ping.ok, true, JSON.stringify(ping));
  assert.equal(JSON.parse(received[0].body).type, 'ping');

  // An API key event is queued and delivered; a member event is not (the pattern filters it).
  await call('POST', '/admin/v1/api-keys', service, { kind: 'publishable', name: 'mobile' });
  await call('POST', '/admin/v1/members', service, { email: 'n@example.com', role: 'developer' });
  await s.projectWebhooks.tick();
  assert.equal(received.length, 2);
  const msg = received[1];
  const body = JSON.parse(msg.body);
  assert.equal(body.type, 'api_key.create');
  assert.equal(body.data.detail.name, 'mobile');
  // The signature verifies with the secret.
  const expected = signStandard(
    hook.secret,
    String(msg.headers['webhook-id']),
    Number(msg.headers['webhook-timestamp']),
    msg.body,
  );
  assert.equal(msg.headers['webhook-signature'], expected);

  // A failing receiver: the delivery stays pending with the error, then redelivers.
  receiverStatus = 500;
  await call('PATCH', `/admin/v1/project-webhooks/${hook.id}`, service, { events: ['*'] });
  received.length = 0;
  await s.projectWebhooks.tick();
  // The PATCH itself is an event (project_webhook.update).
  const deliveries = json(await call('GET', `/admin/v1/project-webhooks/${hook.id}/deliveries`, service)).items;
  const failing = deliveries.find((d: { event: string }) => d.event === 'project_webhook.update');
  assert.equal(failing.status, 'pending');
  assert.equal(failing.last_error, 'HTTP 500');
  receiverStatus = 200;
  await s.ctx.db.query(`UPDATE bauta.project_webhook_deliveries SET next_at = now()`);
  await s.projectWebhooks.tick();
  const done = json(await call('GET', `/admin/v1/project-webhooks/${hook.id}/deliveries?status=delivered`, service));
  assert.ok(done.items.some((d: { event: string }) => d.event === 'project_webhook.update'));
  const redo = await call(
    'POST',
    `/admin/v1/project-webhooks/${hook.id}/deliveries/${done.items[0].id}/redeliver`,
    service,
  );
  assert.equal(redo.statusCode, 202);

  // Rotating the secret returns a new one; the list never shows it.
  const rot = json(await call('POST', `/admin/v1/project-webhooks/${hook.id}/rotate-secret`, service));
  assert.notEqual(rot.secret, hook.secret);
  const list = json(await call('GET', '/admin/v1/project-webhooks', service)).items;
  assert.equal(list[0].secret, undefined);
  assert.equal(list[0].secret_enc, undefined);
  assert.equal(list[0].name, 'Security feed');

  // A private address is refused without WEBHOOK_ALLOW_PRIVATE_NETWORKS.
  const guard = new (await import('../../src/admin/project-webhooks.js')).ProjectWebhooks(s.ctx, false);
  assert.throws(() => guard.validate({ name: 'x', url: 'http://169.254.169.254/', events: ['*'] }, false));

  assert.equal((await call('DELETE', `/admin/v1/project-webhooks/${hook.id}`, service)).statusCode, 204);
});

test('audit log: search by action prefix, actor, text and time; CSV and JSON export', async () => {
  const all = json(await call('GET', '/sentinel/v1/audit-log?action=api_key.*', service));
  assert.ok(all.length >= 3);
  assert.ok(all.every((e: { action: string }) => e.action.startsWith('api_key.')));
  const text = json(await call('GET', '/sentinel/v1/audit-log?q=mobile', service));
  assert.ok(text.some((e: { action: string }) => e.action === 'api_key.create'));
  const none = json(await call('GET', '/sentinel/v1/audit-log?q=mobile&from=2999-01-01', service));
  assert.equal(none.length, 0);
  assert.equal((await call('GET', '/sentinel/v1/audit-log?from=not-a-date', service)).statusCode, 400);
  // Paging backwards.
  const page1 = json(await call('GET', '/sentinel/v1/audit-log?limit=2', service));
  const page2 = json(await call('GET', `/sentinel/v1/audit-log?limit=2&before=${page1[1].id}`, service));
  assert.ok(Number(page2[0].id) < Number(page1[1].id));
  // Wildcards in text are literal.
  assert.equal(json(await call('GET', '/sentinel/v1/audit-log?q=%25%25%25zz', service)).length, 0);

  const facets = json(await call('GET', '/sentinel/v1/audit-log/facets', service));
  assert.ok(facets.actions.some((a: { action: string }) => a.action === 'api_key.create'));

  await s.ctx.db.query(
    `INSERT INTO bauta.audit_log (actor, action, target, detail) VALUES ('=cmd()', 'test.formula', 'a,"b"', '{}')`,
  );
  const csv = await call('GET', '/sentinel/v1/audit-log/export?action=test.formula', service);
  assert.equal(csv.statusCode, 200);
  assert.match(String(csv.headers['content-type']), /text\/csv/);
  assert.match(String(csv.headers['content-disposition']), /attachment; filename="audit-log-.*\.csv"/);
  const lines = csv.body.trim().split('\r\n');
  assert.equal(lines[0], 'id,at,actor,action,target,ip,request_id,detail,prev_hash,hash');
  assert.match(lines[1], /,'=cmd\(\),test\.formula,"a,""b""",/);
  const jl = await call('GET', '/sentinel/v1/audit-log/export?format=json&action=test.formula', service);
  const jlLines = jl.body.trim().split('\n');
  assert.equal(JSON.parse(jlLines[0]).action, 'test.formula');
  // The last line is the signed proof of the range (docs/security.md#verifying-an-export).
  assert.ok(JSON.parse(jlLines[1]).bauta_audit_proof);
  // Exports are themselves audited.
  const exp = json(await call('GET', '/sentinel/v1/audit-log?action=audit_log.export', service));
  assert.equal(exp.length, 2);
});

// ---------------------------------------------------------------------------- members

const PASSWORD = 'Studio-Owner-Passphrase-42';

async function join(email: string, role: string) {
  const inv = await call('POST', '/admin/v1/members', service, { email, role });
  assert.equal(inv.statusCode, 201, inv.body);
  const token = new URL(json(inv).invite_url).hash.split('token=')[1];
  const acc = await call('POST', '/admin/v1/invites/accept', undefined, { token, name: 'x', password: PASSWORD });
  assert.equal(acc.statusCode, 200, acc.body);
  return json(inv).id as string;
}
const signIn = async (email: string, password = PASSWORD) =>
  call('POST', '/admin/v1/session', undefined, { email, password });
const outbox = () => (s.ctx.auth.mailer as unknown as { outbox: { to: string; text: string }[] }).outbox;

test('members: password reset by email ends every session; unknown emails look the same', async () => {
  await join('reset@example.com', 'developer');
  const before = json(await signIn('reset@example.com')).access_token;
  assert.equal((await call('GET', '/admin/v1/me', before)).statusCode, 200);

  const n = outbox().length;
  assert.equal(
    (await call('POST', '/admin/v1/session/reset', undefined, { email: 'nobody@example.com' })).statusCode,
    202,
  );
  assert.equal(outbox().length, n);
  assert.equal(
    (await call('POST', '/admin/v1/session/reset', undefined, { email: 'Reset@Example.com' })).statusCode,
    202,
  );
  assert.equal(outbox().length, n + 1);
  // A second request right away sends nothing more.
  await call('POST', '/admin/v1/session/reset', undefined, { email: 'reset@example.com' });
  assert.equal(outbox().length, n + 1);
  const mail = outbox().at(-1)!;
  assert.equal(mail.to, 'reset@example.com');
  const token = /token=(stp_rst_[A-Za-z0-9_-]{43})/.exec(mail.text)![1];

  const weak = await call('POST', '/admin/v1/session/reset/complete', undefined, { token, password: 'short' });
  assert.equal(weak.statusCode, 422);
  const done = await call('POST', '/admin/v1/session/reset/complete', undefined, {
    token,
    password: 'A-New-Long-Passphrase-77',
  });
  assert.equal(done.statusCode, 200, done.body);
  // Once only; the old session and the old password are gone.
  const again = await call('POST', '/admin/v1/session/reset/complete', undefined, {
    token,
    password: 'Another-Long-One-99',
  });
  assert.equal(again.statusCode, 400);
  assert.equal((await call('GET', '/admin/v1/me', before)).statusCode, 401);
  assert.equal((await signIn('reset@example.com')).statusCode, 400);
  assert.equal((await signIn('reset@example.com', 'A-New-Long-Passphrase-77')).statusCode, 200);
});

test('members: recovery codes sign in in place of the authenticator, once each', async () => {
  const { base32Decode, totp, currentStep } = await import('../../src/auth/mfa.js');
  await join('rc@example.com', 'developer');
  const session = json(await signIn('rc@example.com')).access_token;
  // Without an authenticator there is nothing to recover.
  assert.equal((await call('POST', '/admin/v1/me/recovery-codes', session)).statusCode, 409);
  const setup = json(await call('POST', '/admin/v1/me/mfa', session));
  const secret = base32Decode(setup.secret);
  assert.equal(
    (await call('POST', '/admin/v1/me/mfa/verify', session, { code: totp(secret, currentStep()) })).statusCode,
    200,
  );
  const codes = json(await call('POST', '/admin/v1/me/recovery-codes', session)).codes as string[];
  assert.equal(codes.length, 10);
  assert.ok(codes.every((c) => /^[a-z0-9]{5}-[a-z0-9]{5}$/.test(c)));
  assert.deepEqual(json(await call('GET', '/admin/v1/me/recovery-codes', session)), { total: 10, left: 10 });

  const pending = json(await signIn('rc@example.com'));
  assert.equal(pending.mfa, 'pending');
  const used = await call('POST', '/admin/v1/session/mfa', pending.access_token, { code: codes[0].toUpperCase() });
  assert.equal(used.statusCode, 200, used.body);
  assert.equal(json(used).recovery_code_used, true);
  assert.deepEqual(json(await call('GET', '/admin/v1/me/recovery-codes', session)), { total: 10, left: 9 });
  // The same code again fails.
  const p2 = json(await signIn('rc@example.com')).access_token;
  assert.equal((await call('POST', '/admin/v1/session/mfa', p2, { code: codes[0] })).statusCode, 400);
  const audited = await s.ctx.db.query(
    `SELECT 1 FROM bauta.audit_log WHERE action = 'member.sign_in' AND detail->>'recovery_code' = 'true'`,
  );
  assert.equal(audited.rowCount, 1);
});

test('members: single sign-on through an OpenID provider, limited to the company domain', async () => {
  const { FakeIdp } = await import('./fake-idp.js');
  const idp = await new FakeIdp().start();
  try {
    assert.equal(json(await call('GET', '/admin/v1/session/options')).sso, null);
    s.ctx.cfg.adminSso = {
      issuer: idp.issuer('okta'),
      samlMetadata: null,
      clientId: 'studio',
      secret: 'shh',
      domains: ['corp.example'],
      defaultRole: 'read_only',
      label: 'Sign in with Okta',
    };
    assert.equal(json(await call('GET', '/admin/v1/session/options')).sso.label, 'Sign in with Okta');

    /** Run the redirect dance; returns where the browser lands in Studio. */
    const dance = async (claims: Record<string, unknown>) => {
      const start = await call('GET', '/admin/v1/session/sso');
      assert.equal(start.statusCode, 302, start.body);
      const to = new URL(String(start.headers.location));
      assert.equal(to.origin + to.pathname, `${idp.issuer('okta')}/authorize`);
      assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
      const code = idp.approve('okta', { aud: 'studio', nonce: to.searchParams.get('nonce'), ...claims });
      const back = await call(
        'GET',
        `/admin/v1/session/sso/callback?code=${code}&state=${to.searchParams.get('state')}`,
      );
      assert.equal(back.statusCode, 302);
      return new URL(String(back.headers.location));
    };

    // A new person from the company joins with the default role.
    const landed = await dance({ sub: 'okta-1', email: 'Grace@corp.example', email_verified: true, name: 'Grace' });
    assert.match(landed.hash, /^#\/sso\?code=/);
    const exchangeCode = landed.hash.split('code=')[1];
    const ex = await call('POST', '/admin/v1/session/sso/exchange', undefined, { code: exchangeCode });
    assert.equal(ex.statusCode, 200, ex.body);
    const me = json(await call('GET', '/admin/v1/me', json(ex).access_token));
    assert.equal(me.member.email, 'grace@corp.example');
    assert.equal(me.member.role, 'read_only');
    // The exchange code works once.
    assert.equal(
      (await call('POST', '/admin/v1/session/sso/exchange', undefined, { code: exchangeCode })).statusCode,
      400,
    );
    // Their password can't be changed here: the provider owns it.
    const pw = await call('PUT', '/admin/v1/me/password', json(ex).access_token, {
      current_password: 'x',
      password: 'Whatever-Long-Pass-12',
    });
    assert.equal(pw.statusCode, 409);

    // Other domains, unverified emails, replayed states and a wrong nonce are refused.
    const other = await dance({ sub: 'okta-2', email: 'eve@evil.example', email_verified: true });
    assert.match(decodeURIComponent(other.hash), /#\/signin\?error=evil\.example is not a domain/);
    const unverified = await dance({ sub: 'okta-3', email: 'u@corp.example', email_verified: false });
    assert.match(decodeURIComponent(unverified.hash), /did not confirm your email/);
    const start = await call('GET', '/admin/v1/session/sso');
    const st = new URL(String(start.headers.location)).searchParams.get('state');
    const code = idp.approve('okta', {
      aud: 'studio',
      nonce: 'wrong',
      sub: 'okta-4',
      email: 'n@corp.example',
      email_verified: true,
    });
    const wrongNonce = await call('GET', `/admin/v1/session/sso/callback?code=${code}&state=${st}`);
    assert.match(decodeURIComponent(String(wrongNonce.headers.location)), /nonce/);
    const replay = await call('GET', `/admin/v1/session/sso/callback?code=${code}&state=${st}`);
    assert.match(decodeURIComponent(String(replay.headers.location)), /expired/);

    // An invited member is matched by email and the invitation is accepted.
    await call('POST', '/admin/v1/members', service, { email: 'lin@corp.example', role: 'developer' });
    const lin = await dance({ sub: 'okta-5', email: 'lin@corp.example', email_verified: true });
    const linSession = json(
      await call('POST', '/admin/v1/session/sso/exchange', undefined, { code: lin.hash.split('code=')[1] }),
    ).access_token;
    const linMe = json(await call('GET', '/admin/v1/me', linSession));
    assert.equal(linMe.member.role, 'developer');

    // Without a default role, strangers are turned away.
    s.ctx.cfg.adminSso.defaultRole = null;
    const stranger = await dance({ sub: 'okta-6', email: 'new@corp.example', email_verified: true });
    assert.match(decodeURIComponent(stranger.hash), /not a member of this project/);
  } finally {
    s.ctx.cfg.adminSso = null;
    idp.stop();
  }
});

// ---------------------------------------------------------------------------- MCP sign-in

test('MCP: an AI app discovers, registers, gets consent, calls tools, refreshes and is disconnected', async () => {
  const { createHash, randomBytes } = await import('node:crypto');
  s.ctx.cfg.mcp.enabled = true;
  // 1. No token: 401 that points at the metadata.
  const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  const first = await call('POST', '/mcp', undefined, rpc);
  assert.equal(first.statusCode, 401);
  const www = String(first.headers['www-authenticate']);
  assert.match(www, /resource_metadata="http.*\/\.well-known\/oauth-protected-resource\/mcp"/);
  const prm = json(await call('GET', '/.well-known/oauth-protected-resource/mcp'));
  assert.match(prm.resource, /\/mcp$/);
  const asm = json(await call('GET', '/.well-known/oauth-authorization-server'));
  assert.deepEqual(asm.code_challenge_methods_supported, ['S256']);
  assert.equal(asm.issuer, prm.authorization_servers[0]);

  // 2. Dynamic registration; only https or loopback redirect URIs.
  const badReg = await call('POST', '/admin/v1/oauth/register', undefined, {
    client_name: 'x',
    redirect_uris: ['http://evil.example/cb'],
  });
  assert.equal(badReg.statusCode, 400);
  assert.equal(json(badReg).error, 'invalid_redirect_uri');
  const reg = await call('POST', '/admin/v1/oauth/register', undefined, {
    client_name: 'Claude',
    redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
  });
  assert.equal(reg.statusCode, 201, reg.body);
  const clientId = json(reg).client_id as string;

  // 3. Authorize: off to Studio's consent screen.
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const qs = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st-1',
    scope: 'mcp',
    resource: prm.resource,
  });
  const auth = await call('GET', `/admin/v1/oauth/authorize?${qs}`);
  assert.equal(auth.statusCode, 302);
  const consent = new URL(String(auth.headers.location));
  assert.match(consent.hash, /^#\/mcp-consent\?request=/);
  const request = decodeURIComponent(consent.hash.split('request=')[1]);
  // A redirect URI that wasn't registered never gets a redirect.
  const wrong = await call('GET', `/admin/v1/oauth/authorize?${qs.toString().replace('auth_callback', 'other')}`);
  assert.match(decodeURIComponent(String(wrong.headers.location)), /#\/mcp-consent\?error=/);

  // 4. A developer approves; the request can't be tampered with.
  await join('dev-mcp@example.com', 'developer');
  const session = json(await signIn('dev-mcp@example.com')).access_token;
  const info = json(await call('GET', `/admin/v1/me/mcp-authorize?request=${encodeURIComponent(request)}`, session));
  assert.equal(info.client.name, 'Claude');
  assert.equal(info.client.redirect_host, 'claude.ai');
  assert.ok(!info.permissions.full.includes('access:manage'));
  const tampered = request.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'));
  assert.equal(
    (await call('POST', '/admin/v1/me/mcp-authorize', session, { request: tampered, approve: true })).statusCode,
    400,
  );
  // The service key isn't a member: it can't approve.
  assert.equal((await call('POST', '/admin/v1/me/mcp-authorize', service, { request, approve: true })).statusCode, 403);
  const ok = json(await call('POST', '/admin/v1/me/mcp-authorize', session, { request, approve: true }));
  const back = new URL(ok.redirect);
  assert.equal(back.origin + back.pathname, 'https://claude.ai/api/mcp/auth_callback');
  assert.equal(back.searchParams.get('state'), 'st-1');
  const code = back.searchParams.get('code')!;

  // 5. Token: wrong verifier fails (and burns the code? no: the code is used once either way).
  const tok = (form: Record<string, string>) =>
    s.app.inject({
      method: 'POST',
      url: '/admin/v1/oauth/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams(form).toString(),
      remoteAddress: newIp(),
    });
  const t = await tok({
    grant_type: 'authorization_code',
    code,
    client_id: clientId,
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_verifier: verifier,
  });
  assert.equal(t.statusCode, 200, t.body);
  const tokens = json(t);
  assert.equal(tokens.token_type, 'Bearer');
  assert.match(tokens.refresh_token, /^stp_mcr_/);
  const reuse = await tok({
    grant_type: 'authorization_code',
    code,
    client_id: clientId,
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_verifier: verifier,
  });
  assert.equal(json(reuse).error, 'invalid_grant');

  // 6. The MCP server works with the token; the member's role limits it.
  const list = await s.app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { authorization: `Bearer ${tokens.access_token}` },
    payload: rpc,
    remoteAddress: newIp(),
  });
  assert.equal(list.statusCode, 200, list.body);
  assert.ok(json(list).result.tools.length > 0);
  // MCP connections don't clutter the access token list.
  const pats = json(await call('GET', '/admin/v1/tokens', service)).tokens;
  assert.ok(!pats.some((p: { name: string }) => p.name.startsWith('mcp:')));

  // 7. Refresh rotates; the old refresh token stops working.
  const r1 = json(await tok({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }));
  assert.ok(r1.access_token && r1.refresh_token !== tokens.refresh_token);
  const stale = await tok({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
  assert.equal(json(stale).error, 'invalid_grant');

  // 8. The member sees the connection and disconnects it: every token stops.
  const conns = json(await call('GET', '/admin/v1/me/mcp-connections', session)).items;
  assert.equal(conns.length, 1);
  assert.equal(conns[0].app, 'Claude');
  assert.equal((await call('DELETE', `/admin/v1/me/mcp-connections/${conns[0].id}`, session)).statusCode, 204);
  const after = await s.app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { authorization: `Bearer ${r1.access_token}` },
    payload: rpc,
    remoteAddress: newIp(),
  });
  assert.equal(after.statusCode, 401);
  const dead = await tok({ grant_type: 'refresh_token', refresh_token: r1.refresh_token, client_id: clientId });
  assert.equal(json(dead).error, 'invalid_grant');

  // A declined request goes back with access_denied.
  const auth2 = await call('GET', `/admin/v1/oauth/authorize?${qs}`);
  const req2 = decodeURIComponent(new URL(String(auth2.headers.location)).hash.split('request=')[1]);
  const no = json(await call('POST', '/admin/v1/me/mcp-authorize', session, { request: req2, approve: false }));
  assert.equal(new URL(no.redirect).searchParams.get('error'), 'access_denied');
  const audited = await s.ctx.db.query(`SELECT action FROM bauta.audit_log WHERE action LIKE 'mcp.%' ORDER BY id`);
  assert.deepEqual(
    audited.rows.map((r) => r.action),
    ['mcp.connect', 'mcp.disconnect'],
  );
});
