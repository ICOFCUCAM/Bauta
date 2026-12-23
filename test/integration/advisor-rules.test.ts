import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';
import { noPrivateCluster, privateCluster, type PrivateCluster } from './private-pg.js';

/**
 * Advisor rules that had no test of their own: each fires on a state made for it, and the finding
 * is resolved on the next run once the state is fixed.
 */
let s: Server;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_advisor_rules', { ADVISOR_INTERVAL_MINUTES: '0' });
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s?.close();
  delete process.env.ADVISOR_INTERVAL_MINUTES;
});

type F = { kind: string; object: string; level: string; title: string; sql?: string; resolved_at: string | null };
const admin = (srv: Server, key: string, method: string, url: string, payload?: unknown) =>
  srv.app.inject({
    method: method as 'GET',
    url,
    remoteAddress: '127.0.0.1',
    headers: { apikey: key },
    ...(payload !== undefined && { payload: payload as object }),
  });
/** Run the advisor; the open findings of one kind. */
async function open(kind: string, srv = s, key = service) {
  const r = await admin(srv, key, 'POST', '/admin/v1/database/advisor/run');
  assert.equal(r.statusCode, 200, r.body);
  const all = (await admin(srv, key, 'GET', '/admin/v1/advisors')).json().findings as F[];
  return all.filter((f) => f.kind === kind && !f.resolved_at);
}
const settings = async (values: Record<string, unknown>) => {
  const r = await admin(s, service, 'PATCH', '/admin/v1/settings', { values });
  assert.equal(r.statusCode, 200, r.body);
};

test('unused_index: a large index never scanned, gone once dropped (247)', async () => {
  await s.ctx.db.query(`
    CREATE TABLE public.events (id bigint PRIMARY KEY, label text);
    INSERT INTO public.events SELECT g, md5(g::text) FROM generate_series(1, 40000) g;
    CREATE INDEX events_label_idx ON public.events (label);
    CREATE INDEX events_small_idx ON public.events (id) WHERE id < 0;
  `);
  const found = await open('unused_index');
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.match(found[0].title, /public\.events_label_idx has never been used \(\d+ MB\)/);
  assert.equal(found[0].level, 'info');
  assert.equal(found[0].sql, 'DROP INDEX CONCURRENTLY public.events_label_idx;');
  // The primary key and the small partial index are not reported.
  await s.ctx.db.query(found[0].sql!);
  assert.deepEqual(await open('unused_index'), []);
});

test('foreign_table_in_api: a foreign table the API roles can read, fixed by its revoke (262)', async () => {
  await s.ctx.db.query(`
    CREATE EXTENSION IF NOT EXISTS postgres_fdw;
    CREATE SERVER elsewhere FOREIGN DATA WRAPPER postgres_fdw OPTIONS (dbname 'elsewhere');
    CREATE FOREIGN TABLE public.remote_orders (id int, total numeric) SERVER elsewhere;
    GRANT SELECT ON public.remote_orders TO anon;
  `);
  const found = await open('foreign_table_in_api');
  assert.equal(found.length, 1);
  assert.equal(found[0].object, 'public.remote_orders');
  assert.equal(found[0].level, 'warn');
  assert.match(found[0].title, /Foreign table public\.remote_orders is readable through the API/);
  await s.ctx.db.query(found[0].sql!);
  assert.deepEqual(await open('foreign_table_in_api'), []);
});

test('network_restrictions_unset: production with no allowlist, cleared by one (93, 265)', async () => {
  // Not reported outside production.
  assert.deepEqual(await open('network_restrictions_unset'), []);
  const env = s.ctx.cfg.env;
  s.ctx.cfg.env = 'production';
  try {
    const found = await open('network_restrictions_unset');
    assert.equal(found.length, 1);
    assert.equal(found[0].level, 'info');
    await settings({ NETWORK_ALLOWLIST: ['127.0.0.1/32', '10.0.0.0/8'] });
    assert.deepEqual(s.ctx.cfg.networkAllowlist, ['127.0.0.1/32', '10.0.0.0/8']);
    assert.deepEqual(await open('network_restrictions_unset'), []);
  } finally {
    await settings({ NETWORK_ALLOWLIST: null });
    s.ctx.cfg.env = env;
  }
});

test('auth_insufficient_mfa_options: no TOTP, phone codes or passkeys; cleared by any of them (144, 270)', async () => {
  const a = s.ctx.cfg.auth;
  assert.equal(a.mfa.totpEnabled, true);
  // Passkeys are always offered on SITE_URL's origin, so a valid configuration always has one
  // second factor; the state without any is made here by emptying the passkey origins.
  assert.ok(a.passkeys.origins.length);
  const origins = a.passkeys.origins;
  const phone = { enabled: a.mfa.phoneEnabled, provider: a.sms.provider };
  try {
    await settings({ AUTH_MFA_TOTP_ENABLED: false });
    assert.equal(a.mfa.totpEnabled, false);
    assert.deepEqual(await open('auth_insufficient_mfa_options'), [], 'passkeys are still there');
    a.passkeys.origins = [];
    const found = await open('auth_insufficient_mfa_options');
    assert.equal(found.length, 1);
    assert.equal(found[0].level, 'warn');
    // Phone codes are a second factor when an SMS provider can send them.
    a.mfa.phoneEnabled = true;
    assert.equal((await open('auth_insufficient_mfa_options')).length, 1, 'no SMS provider: no phone codes');
    a.sms.provider = 'twilio';
    assert.deepEqual(await open('auth_insufficient_mfa_options'), []);
    a.mfa.phoneEnabled = phone.enabled;
    a.sms.provider = phone.provider;
    assert.equal((await open('auth_insufficient_mfa_options')).length, 1);
    // Turning authenticator apps back on fixes it.
    await settings({ AUTH_MFA_TOTP_ENABLED: null });
    assert.deepEqual(await open('auth_insufficient_mfa_options'), []);
  } finally {
    a.passkeys.origins = origins;
    a.mfa.phoneEnabled = phone.enabled;
    a.sms.provider = phone.provider;
  }
});

test('no_backup_admin: a single active administrator, cleared by a second (146, 273)', async () => {
  const join = async (email: string, role: string) => {
    const inv = await admin(s, service, 'POST', '/admin/v1/members', { email, role });
    assert.equal(inv.statusCode, 201, inv.body);
    const token = new URL(inv.json().invite_url).hash.split('token=')[1];
    const acc = await s.app.inject({
      method: 'POST',
      url: '/admin/v1/invites/accept',
      remoteAddress: '127.0.0.1',
      payload: { token, name: email, password: 'Advisor-Rules-Passphrase-42' },
    });
    assert.equal(acc.statusCode, 200, acc.body);
  };
  // No members at all (service key only): nothing to report.
  assert.deepEqual(await open('no_backup_admin'), []);
  await join('first.admin@example.com', 'admin');
  assert.equal((await open('no_backup_admin')).length, 1);
  // A developer is not a backup administrator; an invited admin who hasn't joined isn't either.
  await join('dev@example.com', 'developer');
  await admin(s, service, 'POST', '/admin/v1/members', { email: 'pending.admin@example.com', role: 'admin' });
  const still = await open('no_backup_admin');
  assert.equal(still.length, 1);
  assert.equal(still[0].level, 'warn');
  await join('second.admin@example.com', 'admin');
  assert.deepEqual(await open('no_backup_admin'), []);
});

test('functions_error_rate_high: Edge Functions failing in every window, cleared when they stop (288)', async () => {
  await s.ctx.db.query(`
    INSERT INTO bauta.request_stats (minute, service, route, method, status_class, count, buckets)
    SELECT date_trunc('minute', now()) - make_interval(mins => m), 'functions', '/functions/v1/:name', 'POST', c, n, '{}'
      FROM (VALUES (1), (6), (11)) w(m), (VALUES (2, 80), (5, 20)) x(c, n);
  `);
  const found = await open('functions_error_rate_high');
  assert.equal(found.length, 1);
  assert.match(found[0].title, /Edge Functions/);
  assert.match(found[0].title, /20%/);
  // The failures stop: the latest window is clean.
  await s.ctx.db.query(
    `UPDATE bauta.request_stats SET count = 0 WHERE service = 'functions' AND status_class = 5
        AND minute > date_trunc('minute', now()) - interval '5 minutes'`,
  );
  assert.deepEqual(await open('functions_error_rate_high'), []);
});

let pc: PrivateCluster | undefined;
after(async () => {
  await pc?.stop();
});

test(
  'connections_near_limit and the database connections check: busy, then calm again (284)',
  { skip: noPrivateCluster },
  async () => {
    pc = await privateCluster(5472, { max_connections: '40' });
    const p = await pc.server('bauta_test_advisor_conns', { DB_POOL_MAX: '4', ADVISOR_INTERVAL_MINUTES: '0' });
    const key = await p.ctx.jwt.serviceKey;
    const health = async () => {
      // Project-wide database measurements are taken once a minute: forget the last, sample now.
      await p.ctx.db.query(`DELETE FROM bauta.metric_points WHERE node = 'project'`);
      await p.sampler.sample();
      const r = await admin(p, key, 'GET', '/admin/v1/health');
      assert.equal(r.statusCode, 200, r.body);
      return (r.json().checks as { id: string; status: string; title: string }[]).find(
        (c) => c.id === 'db-connections',
      );
    };
    assert.deepEqual(await open('connections_near_limit', p, key), []);
    assert.equal((await health())?.status, 'ok');

    // Fill the server to over 80% of max_connections with client sessions.
    const count = async () =>
      Number(
        (await p.ctx.db.query(`SELECT count(*) AS n FROM pg_stat_activity WHERE backend_type = 'client backend'`))
          .rows[0].n,
      );
    const clients: pg.Client[] = [];
    try {
      for (let n = await count(); n <= 34; n++) {
        const c = new pg.Client({ connectionString: pc.url });
        await c.connect();
        clients.push(c);
      }
      const found = await open('connections_near_limit', p, key);
      assert.equal(found.length, 1);
      assert.match(found[0].title, /^\d+ of 40 connections are in use$/);
      assert.match(found[0].title.split(' ')[0], /^3[3-9]$/);
      const busy = await health();
      assert.notEqual(busy?.status, 'ok');
      assert.match(busy!.title, /Database connections: \d+% of the maximum/);
    } finally {
      for (const c of clients) await c.end();
    }
    for (let i = 0; i < 50 && (await count()) > 20; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(await open('connections_near_limit', p, key), []);
    assert.equal((await health())?.status, 'ok');
  },
);
