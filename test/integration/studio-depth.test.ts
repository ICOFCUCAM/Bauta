import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer as createHttp, type IncomingMessage, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SecretBox } from '../../src/auth/mfa.js';
import { signatureBase, sign } from '../../src/auth/oauth1.js';
import { loadConfig } from '../../src/config.js';
import { createServer, type Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/**
 * Studio depth (gap batch 11): auth hooks set up from Studio with the send-email and send-SMS
 * templates, runtime pool and backup settings, the PITR checklist, a webhook endpoint by id,
 * the theme on the member's account, the bundled documents, the deprecated Twitter (OAuth 1.0a)
 * and legacy Slack sign-ins against a local fake provider, and re-sealing after a JWT secret change.
 */
// The Studio module is plain JS outside the server's type project.
const studioModule: string = '../../studio/app/pages/sql-templates.js';
const { SQL_TEMPLATES } = (await import(studioModule)) as { SQL_TEMPLATES: { id: string; sql: string }[] };
const template = (id: string) => {
  const t = SQL_TEMPLATES.find((x) => x.id === id);
  assert.ok(t, id);
  return t.sql;
};

let s: Server;
let service: string;
let anon: string;
let fake: HttpServer;
let fakeUrl = '';
const seen: { method: string; path: string; auth?: string }[] = [];

const readBody = (r: IncomingMessage) =>
  new Promise<string>((ok) => {
    let b = '';
    r.on('data', (c) => (b += c));
    r.on('end', () => ok(b));
  });

/** The fake provider checks every OAuth 1.0a signature, as Twitter does. */
function oauth1Valid(req: IncomingMessage, tokenSecret: string) {
  const header = String(req.headers.authorization ?? '');
  if (!header.startsWith('OAuth ')) return null;
  const params = Object.fromEntries(
    [...header.slice(6).matchAll(/([\w]+)="([^"]*)"/g)].map((m) => [
      decodeURIComponent(m[1]),
      decodeURIComponent(m[2]),
    ]),
  );
  const { oauth_signature: got, ...rest } = params;
  const base = signatureBase(req.method!, `${fakeUrl}${req.url}`, Object.entries(rest));
  return got === sign(base, 'tw-consumer-secret', tokenSecret) && rest.oauth_consumer_key === 'tw-key' ? rest : null;
}

before(async () => {
  fake = createHttp(async (req, res) => {
    await readBody(req);
    seen.push({ method: req.method!, path: req.url!, auth: req.headers.authorization });
    const url = req.url!.split('?')[0];
    // Twitter, OAuth 1.0a
    if (url === '/tw/request_token') {
      const p = oauth1Valid(req, '');
      if (!p || !p.oauth_callback?.endsWith('/auth/v1/callback')) return void res.writeHead(401).end('bad signature');
      return void res.end('oauth_token=rt1&oauth_token_secret=rts1&oauth_callback_confirmed=true');
    }
    if (url === '/tw/access_token') {
      const p = oauth1Valid(req, 'rts1');
      if (!p || p.oauth_token !== 'rt1' || p.oauth_verifier !== 'ver1') return void res.writeHead(401).end('no');
      return void res.end('oauth_token=at1&oauth_token_secret=ats1&user_id=42&screen_name=ada');
    }
    if (url === '/tw/verify') {
      const p = oauth1Valid(req, 'ats1');
      res.setHeader('content-type', 'application/json');
      if (!p || p.oauth_token !== 'at1') return void res.writeHead(401).end('{}');
      return void res.end(
        JSON.stringify({ id: 42, id_str: '42', name: 'Ada', screen_name: 'ada', email: 'Ada@Example.com' }),
      );
    }
    // Slack, the sign-in before OpenID Connect
    res.setHeader('content-type', 'application/json');
    if (url === '/slack/token')
      return void res.end(
        JSON.stringify({ ok: true, access_token: 'xoxb-app', authed_user: { id: 'U1', access_token: 'xoxp-user' } }),
      );
    if (url === '/slack/identity')
      return void res.end(
        JSON.stringify(
          req.headers.authorization === 'Bearer xoxp-user'
            ? { ok: true, user: { id: 'U1', name: 'Sam', email: 'Sam@Example.com' }, team: { id: 'T1', name: 'Acme' } }
            : { ok: false, error: 'invalid_auth' },
        ),
      );
    res.writeHead(404).end('{}');
  });
  await new Promise<void>((ok) => fake.listen(0, '127.0.0.1', ok));
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  s = await freshServer('bauta_test_studio_depth', {
    SMS_PROVIDER: 'memory',
    AUTH_SMS_RATE_LIMIT: '0',
    AUTH_EMAIL_RATE_LIMIT: '0',
    AUTH_TWITTER_LEGACY_CLIENT_ID: 'tw-key',
    AUTH_TWITTER_LEGACY_SECRET: 'tw-consumer-secret',
    AUTH_TWITTER_LEGACY_REQUEST_TOKEN_URL: `${fakeUrl}/tw/request_token`,
    AUTH_TWITTER_LEGACY_AUTHORIZE_URL: `${fakeUrl}/tw/authenticate`,
    AUTH_TWITTER_LEGACY_TOKEN_URL: `${fakeUrl}/tw/access_token`,
    AUTH_TWITTER_LEGACY_USERINFO_URL: `${fakeUrl}/tw/verify?include_email=true&skip_status=true`,
    AUTH_SLACK_LEGACY_CLIENT_ID: 'slack-id',
    AUTH_SLACK_LEGACY_SECRET: 'slack-secret',
    AUTH_SLACK_LEGACY_AUTHORIZE_URL: `${fakeUrl}/slack/authorize`,
    AUTH_SLACK_LEGACY_TOKEN_URL: `${fakeUrl}/slack/token`,
    AUTH_SLACK_LEGACY_USERINFO_URL: `${fakeUrl}/slack/identity`,
  });
  service = await s.ctx.jwt.serviceKey;
  anon = await s.ctx.jwt.anonKey;
});

after(async () => {
  await s?.close();
  fake?.close();
  for (const k of Object.keys(process.env)) if (/^AUTH_(TWITTER|SLACK)_LEGACY_/.test(k)) delete process.env[k];
  for (const k of ['SMS_PROVIDER', 'AUTH_SMS_RATE_LIMIT', 'AUTH_EMAIL_RATE_LIMIT']) delete process.env[k];
});

const call = (method: string, url: string, key: string | undefined, payload?: object) =>
  s.app.inject({
    method: method as 'GET',
    url,
    payload,
    headers: key ? { apikey: key } : {},
    remoteAddress: newIp(),
  });
const settings = (values: Record<string, unknown>) => call('PATCH', '/admin/v1/settings', service, { values });
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

test('auth hooks: the send-SMS and send-email templates, set up as Studio does, deliver through their outboxes', async () => {
  await s.ctx.db.query(template('hook-send-sms'));
  await s.ctx.db.query(template('hook-send-email'));
  // Studio's hook picker saves AUTH_HOOK_* through the settings API: no restart.
  const bad = await settings({ AUTH_HOOK_SEND_SMS: 'not a function' });
  assert.equal(bad.statusCode, 422, bad.body);
  const http = await settings({ AUTH_HOOK_SEND_EMAIL: 'https://hooks.example.com/email' });
  assert.equal(http.statusCode, 422, 'an HTTPS hook needs the signing secret');
  assert.match(http.json().message, /AUTH_HOOK_SECRET/);
  const r = await settings({
    AUTH_HOOK_SEND_SMS: 'public.send_sms_hook',
    AUTH_HOOK_SEND_EMAIL: 'public.send_email_hook',
  });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(s.ctx.cfg.auth.hooks.sendSms, 'public.send_sms_hook');

  const sms = await call('POST', '/auth/v1/otp', anon, { phone: '+14155550123' });
  assert.equal(sms.statusCode, 200, sms.body);
  const texts = (await s.ctx.db.query(`SELECT phone, otp, message FROM public.auth_sms_outbox`)).rows;
  assert.equal(texts.length, 1, 'delivered by the hook');
  assert.equal(texts[0].phone, '+14155550123');
  assert.match(texts[0].otp, /^\d{6}$/);
  assert.ok(texts[0].message.includes(texts[0].otp));
  assert.equal(s.ctx.auth.sms.outbox.length, 0, 'not through the SMS provider');
  const ok = await call('POST', '/auth/v1/verify', anon, { type: 'sms', phone: '+14155550123', token: texts[0].otp });
  assert.equal(ok.statusCode, 200, ok.body);

  const mail = await call('POST', '/auth/v1/otp', anon, { email: 'hooked@example.com' });
  assert.equal(mail.statusCode, 200, mail.body);
  const mails = (await s.ctx.db.query(`SELECT email, action, token FROM public.auth_email_outbox`)).rows;
  assert.equal(mails.length, 1);
  assert.equal(mails[0].email, 'hooked@example.com');
  assert.match(mails[0].token, /^\d{6}$/);
  assert.equal(s.ctx.auth.mailer.outbox.filter((m) => m.to === 'hooked@example.com').length, 0, 'not through SMTP');
  // The outboxes hold one-time codes: never readable through the Data API.
  const leak = await s.ctx.db.query(
    `SELECT has_table_privilege('anon', 'public.auth_sms_outbox', 'SELECT') AS a,
            has_table_privilege('authenticated', 'public.auth_email_outbox', 'SELECT') AS b`,
  );
  assert.deepEqual(leak.rows[0], { a: false, b: false });

  // "Turn off" stores an empty value: back to the SMS provider.
  assert.equal((await settings({ AUTH_HOOK_SEND_SMS: '', AUTH_HOOK_SEND_EMAIL: '' })).statusCode, 200);
  assert.equal(s.ctx.cfg.auth.hooks.sendSms, undefined);
  await call('POST', '/auth/v1/otp', anon, { phone: '+14155550124' });
  assert.equal(s.ctx.auth.sms.outbox.length, 1);
  const list = (await call('GET', '/admin/v1/settings?section=auth.hooks', service)).json();
  assert.ok(list.sections[0].settings.some((x: { key: string }) => x.key === 'AUTH_HOOK_SEND_SMS'));
});

test('pool sizes change at runtime; Auth can have its own pool', async () => {
  assert.equal(s.ctx.db.poolStats().auth, null, 'shared by default');
  assert.equal((await settings({ DB_POOL_MAX: 7 })).statusCode, 200);
  assert.equal(s.ctx.cfg.dbPoolMax, 7);
  assert.equal(s.ctx.db.poolStats().main.max, 7, 'applied without a restart');
  const r = await settings({ AUTH_DB_POOL_MAX: 3 });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().restart_required, []);
  assert.equal(s.ctx.db.poolStats().auth?.max, 3);
  const before = s.ctx.db.poolStats().main.open;
  await call('POST', '/auth/v1/token?grant_type=password', anon, { email: 'nobody@example.com', password: 'x' });
  assert.ok((s.ctx.db.poolStats().auth?.open ?? 0) >= 1, 'Auth queries ran on its own pool');
  assert.ok(s.ctx.db.poolStats().main.open >= before);
  // The connection budget counts it.
  const { analyze } = await import('../../src/schema/advisor.js');
  s.ctx.cfg.authDbPoolMax = 990;
  try {
    const f = (await analyze(s.ctx.db, { cfg: s.ctx.cfg })).find((x) => x.kind === 'db_connection_budget');
    assert.match(f?.detail ?? '', /AUTH_DB_POOL_MAX 990/);
  } finally {
    s.ctx.cfg.authDbPoolMax = 3;
  }
  assert.equal((await settings({ AUTH_DB_POOL_MAX: 0, DB_POOL_MAX: null })).statusCode, 200);
  assert.equal(s.ctx.db.poolStats().auth, null);
  assert.equal(s.ctx.db.poolStats().main.max, 20);
});

test('backup schedule and retention are runtime settings; PITR lists what turning it on needs', async () => {
  const before = (await call('GET', '/admin/v1/backups', service)).json().settings;
  assert.equal(before.schedule, null);
  assert.equal((await settings({ BACKUP_SCHEDULE: 'every day' })).statusCode, 422);
  const r = await settings({ BACKUP_SCHEDULE: '15 3 * * *', BACKUP_RETENTION_COUNT: 3, PITR_RETENTION_DAYS: 2 });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().restart_required, []);
  const after = (await call('GET', '/admin/v1/backups', service)).json().settings;
  assert.equal(after.schedule, '15 3 * * *');
  assert.equal(after.retention.count, 3);
  const next = new Date(after.next_run_at);
  assert.equal(next.getUTCHours(), 3);
  assert.equal(next.getUTCMinutes(), 15);
  // Only those values follow the settings: the replication URL (rewritten by failovers) stays.
  assert.equal(s.ctx.cfg.backups.pitr.retentionDays, 2);
  assert.equal(s.ctx.cfg.backups.pitr.replicationUrl, s.ctx.cfg.databaseUrl);
  assert.equal((await settings({ BACKUP_SCHEDULE: null, BACKUP_RETENTION_COUNT: null })).statusCode, 200);
  assert.equal((await call('GET', '/admin/v1/backups', service)).json().settings.schedule, null);

  const pitr = (await call('GET', '/admin/v1/backups/pitr', service)).json();
  assert.equal(pitr.settings.enabled, false);
  assert.deepEqual(
    pitr.readiness.checks.map((c: { id: string }) => c.id),
    ['wal_level', 'wal_senders', 'replication_slots', 'replication_role'],
  );
  assert.ok(pitr.readiness.steps.some((x: string) => x.includes('PITR_ENABLED=true')));
});

test('an event webhook endpoint can be read by id (Studio links to #/api/~webhooks/<id>)', async () => {
  const created = await call('POST', '/admin/v1/project-webhooks', service, {
    name: 'Ops',
    url: 'https://hooks.example.com/ops',
    events: ['member.*'],
  });
  assert.equal(created.statusCode, 201, created.body);
  const one = await call('GET', `/admin/v1/project-webhooks/${created.json().id}`, service);
  assert.equal(one.statusCode, 200, one.body);
  assert.equal(one.json().name, 'Ops');
  assert.deepEqual(one.json().last_7_days, { pending: 0, failed: 0, delivered: 0 });
  assert.equal(one.json().secret, undefined, 'the secret is never returned again');
  const missing = await call('GET', '/admin/v1/project-webhooks/00000000-0000-4000-8000-000000000000', service);
  assert.equal(missing.statusCode, 404);
  assert.ok(
    [401, 403].includes((await call('GET', `/admin/v1/project-webhooks/${created.json().id}`, anon)).statusCode),
  );
});

test('the theme is kept on the member account, next to the shortcuts', async () => {
  const inv = (
    await call('POST', '/admin/v1/members', service, { email: 'thea@example.com', role: 'developer' })
  ).json();
  const token = new URL(inv.invite_url).hash.split('token=')[1];
  const password = 'Theme-Passphrase-42';
  assert.equal(
    (await call('POST', '/admin/v1/invites/accept', undefined, { token, name: 'Thea', password })).statusCode,
    200,
  );
  const session = (await call('POST', '/admin/v1/session', undefined, { email: 'thea@example.com', password })).json()
    .access_token as string;
  assert.deepEqual((await call('GET', '/admin/v1/me/preferences', session)).json(), { shortcuts: {} });
  await call('PUT', '/admin/v1/me/preferences', session, { shortcuts: { palette: 'mod+shift+p' } });
  const put = await call('PUT', '/admin/v1/me/preferences', session, { theme: 'dark' });
  assert.equal(put.statusCode, 200, put.body);
  assert.deepEqual(put.json(), { shortcuts: { palette: 'mod+shift+p' }, theme: 'dark' }, 'the shortcuts stay');
  // Saving shortcuts keeps the theme.
  await call('PUT', '/admin/v1/me/preferences', session, { shortcuts: {} });
  assert.deepEqual((await call('GET', '/admin/v1/me/preferences', session)).json(), { shortcuts: {}, theme: 'dark' });
  assert.equal((await call('PUT', '/admin/v1/me/preferences', session, { theme: 'neon' })).statusCode, 400);
  await call('PUT', '/admin/v1/me/preferences', session, { theme: null });
  assert.deepEqual((await call('GET', '/admin/v1/me/preferences', session)).json(), { shortcuts: {} });
});

test('the licence and policy documents are served from this installation, exactly as written', async () => {
  const list = await call('GET', '/admin/v1/documents', service);
  assert.equal(list.statusCode, 200, list.body);
  const ids = list.json().items.map((d: { id: string; available: boolean }) => [d.id, d.available]);
  assert.deepEqual(ids.slice(0, 4), [
    ['licence', true],
    ['security', true],
    ['code-of-conduct', true],
    ['contributing', true],
  ]);
  const lic = await call('GET', '/admin/v1/documents/licence', service);
  assert.equal(lic.statusCode, 200);
  assert.match(String(lic.headers['content-type']), /^text\/plain/);
  assert.equal(lic.body, readFileSync(new URL('../../LICENSE', import.meta.url), 'utf8'));
  const sec = await call('GET', '/admin/v1/documents/security', service);
  assert.equal(sec.body, readFileSync(new URL('../../SECURITY.md', import.meta.url), 'utf8'));
  assert.ok([403, 404].includes((await call('GET', '/admin/v1/documents/..%2Fpackage.json', service)).statusCode));
  assert.equal((await call('GET', '/admin/v1/documents/package', service)).statusCode, 404);
  assert.ok([401, 403].includes((await call('GET', '/admin/v1/documents/licence', anon)).statusCode));
});

test('Twitter (OAuth 1.0a, deprecated): signed request token, approval, access token and profile', async () => {
  // Off unless configured.
  const plain = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^AUTH_(TWITTER|SLACK)_LEGACY_/.test(k)),
  );
  assert.equal(loadConfig(plain).auth.oauth.twitter_legacy, undefined);
  assert.equal(loadConfig(plain).auth.oauth.slack_legacy, undefined);
  const providers = (await call('GET', '/admin/v1/auth/providers', service)).json();
  const tw = providers.find((p: { name: string }) => p.name === 'twitter_legacy');
  assert.match(tw.deprecated, /prefer X/);
  const diag = (await call('POST', '/admin/v1/auth/providers/twitter_legacy/test', service)).json();
  assert.equal(diag.checks.find((c: { check: string }) => c.check === 'credentials').status, 'ok');

  const start = await call(
    'GET',
    '/auth/v1/authorize?provider=twitter_legacy&redirect_to=http://localhost:3000/cb',
    anon,
  );
  assert.equal(start.statusCode, 302, start.body);
  const to = new URL(start.headers.location as string);
  assert.equal(to.origin + to.pathname, `${fakeUrl}/tw/authenticate`);
  assert.equal(to.searchParams.get('oauth_token'), 'rt1');

  const back = await call('GET', '/auth/v1/callback?oauth_token=rt1&oauth_verifier=ver1', anon);
  assert.equal(back.statusCode, 303, back.body);
  const frag = new URLSearchParams(String(back.headers.location).split('#')[1]);
  assert.ok(frag.get('access_token'), String(back.headers.location));
  assert.equal(frag.get('provider_token'), 'at1');
  const claims = claimsOf(frag.get('access_token')!);
  assert.equal(claims.email, 'ada@example.com');
  assert.deepEqual(claims.app_metadata.providers, ['email', 'twitter_legacy']);
  const verify = seen.find((x) => x.path.startsWith('/tw/verify'))!;
  assert.match(verify.auth!, /oauth_token="at1"/);

  // The request token works once; a refusal at the provider comes back as an error.
  const again = await call('GET', '/auth/v1/callback?oauth_token=rt1&oauth_verifier=ver1', anon);
  assert.match(String(again.headers.location), /error=invalid_request/);
  await call('GET', '/auth/v1/authorize?provider=twitter_legacy', anon);
  const denied = await call('GET', '/auth/v1/callback?denied=rt1', anon);
  assert.match(String(denied.headers.location), /error=access_denied/);
});

test('Slack (legacy, deprecated): user scopes, the user token from authed_user, users.identity', async () => {
  const start = await call('GET', '/auth/v1/authorize?provider=slack_legacy', anon);
  const to = new URL(start.headers.location as string);
  assert.equal(to.searchParams.get('user_scope'), 'identity.basic,identity.email,identity.avatar');
  assert.equal(to.searchParams.has('scope'), false);
  const back = await call('GET', `/auth/v1/callback?state=${to.searchParams.get('state')}&code=c1`, anon);
  assert.equal(back.statusCode, 303, back.body);
  const frag = new URLSearchParams(String(back.headers.location).split('#')[1]);
  assert.ok(frag.get('access_token'), String(back.headers.location));
  assert.equal(frag.get('provider_token'), 'xoxp-user', 'the user token, not the app token');
  assert.equal(claimsOf(frag.get('access_token')!).email, 'sam@example.com');
  const providers = (await call('GET', '/admin/v1/auth/providers', service)).json();
  assert.match(providers.find((p: { name: string }) => p.name === 'slack_legacy').deprecated, /prefer Slack/);
  const section = (await call('GET', '/admin/v1/settings?section=auth.providers.slack_legacy', service)).json();
  assert.match(section.sections[0].description, /^Deprecated/);
  assert.equal(
    section.sections[0].settings.find((x: { key: string }) => x.key === 'AUTH_SLACK_LEGACY_ENABLED').value,
    true,
  );
});

test('JWT secret: Studio re-seals stored secrets like rotate-jwt-secret, only when confirmed, and audits it', async () => {
  const OLD = 'test-secret-Kq8#vN2$pL5@wR9!zX3&mT6^bY1*cF4-hJ7';
  const NEW = 'studio-rotated-secret-4hT!q9Lz#2wXp@7cMv$5rKb^1n';
  let r2 = await freshServer('bauta_test_studio_depth_jwt');
  await r2.ctx.db.query(`INSERT INTO bauta.function_secrets (name, value_enc) VALUES ('API_TOKEN', $1)`, [
    new SecretBox(OLD, 'function-secret-encryption', true).seal(Buffer.from('fn-value')),
  ]);
  const idle = await r2.app.inject({
    method: 'POST',
    url: '/admin/v1/jwt-secret/reseal',
    headers: { apikey: await r2.ctx.jwt.serviceKey },
    payload: { confirm: 'reseal' },
  });
  assert.equal(idle.statusCode, 409, 'nothing to rotate without a previous secret');
  await r2.close();
  try {
    Object.assign(process.env, { BAUTA_JWT_SECRET: NEW, BAUTA_JWT_SECRET_PREVIOUS: OLD });
    r2 = await createServer(loadConfig(), { logger: false });
    const key = await r2.ctx.jwt.serviceKey;
    const ask = (method: string, url: string, payload?: object) =>
      r2.app.inject({ method: method as 'GET', url, payload, headers: { apikey: key }, remoteAddress: newIp() });
    const state = (await ask('GET', '/admin/v1/jwt-secret')).json();
    assert.equal(state.previous_set, true);
    assert.equal(state.last_rotation, null);
    const pending = state.pending.find((p: { label: string }) => /function/i.test(p.label));
    assert.equal(pending?.pending, 1, JSON.stringify(state.pending));

    assert.equal(
      (await ask('POST', '/admin/v1/jwt-secret/reseal', {})).statusCode,
      400,
      'refused without confirmation',
    );
    const dry = await ask('POST', '/admin/v1/jwt-secret/reseal', { dry_run: true });
    assert.equal(dry.statusCode, 200, dry.body);
    assert.equal(dry.json().dry_run, true);
    assert.equal((await ask('GET', '/admin/v1/jwt-secret')).json().last_rotation, null, 'the dry run changed nothing');

    const done = await ask('POST', '/admin/v1/jwt-secret/reseal', { confirm: 'reseal', grace_days: 3 });
    assert.equal(done.statusCode, 200, done.body);
    const after = (await ask('GET', '/admin/v1/jwt-secret')).json();
    assert.deepEqual(after.pending, []);
    assert.match(after.last_rotation.actor, /^studio:/);
    const row = (await r2.ctx.db.query(`SELECT value_enc FROM bauta.function_secrets WHERE name = 'API_TOKEN'`))
      .rows[0];
    assert.equal(
      new SecretBox(NEW, 'function-secret-encryption', true).open(row.value_enc).toString(),
      'fn-value',
      'sealed with the new secret',
    );
    const log = await r2.ctx.db.query(`SELECT detail FROM bauta.audit_log WHERE action = 'jwt_secret.reseal'`);
    assert.equal(log.rows.length, 1);
  } finally {
    await r2.close();
    process.env.BAUTA_JWT_SECRET = OLD;
    delete process.env.BAUTA_JWT_SECRET_PREVIOUS;
  }
});
