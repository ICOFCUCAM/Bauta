import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

/** Retention, function version history and rollback, and configuration drift (design 11). */

let s: Server;
let service: string;
const archiveDir = mkdtempSync(path.join(os.tmpdir(), 'stopalava-archive-'));
const hasDeno = spawnSync('deno', ['--version']).status === 0;

before(async () => {
  s = await freshServer('stopalava_test_trust_ops', {
    SECURITY_EVENT_RETENTION_DAYS: '30',
    SECURITY_EVENT_ARCHIVE: 'true',
    WEBHOOK_DELIVERY_RETENTION_DAYS: '7',
    RETENTION_ARCHIVE_DIR: archiveDir,
    FUNCTIONS_DIR: '/tmp/stopalava-test-functions-trust',
  });
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
});

const admin = (method: string, url: string, payload?: unknown) =>
  s.app.inject({
    method: method as 'GET',
    url,
    remoteAddress: '127.0.0.1',
    headers: { apikey: service },
    ...(payload !== undefined && { payload: payload as object }),
  });

test('retention: old security events are archived then deleted; finished webhook deliveries pruned, pending kept', async () => {
  const db = s.ctx.db;
  await db.query(`DELETE FROM sentinel.events`);
  await db.query(`
    INSERT INTO sentinel.events (at, ip, kind, rule_id, severity, path) VALUES
      (now() - interval '45 days', '203.0.113.1', 'waf_block', 'sqli-union', 4, '/old-1'),
      (now() - interval '40 days', '203.0.113.2', 'waf_block', 'xss-script', 4, '/old-2'),
      (now() - interval '2 days', '203.0.113.3', 'waf_block', 'probe-paths', 5, '/recent');
    INSERT INTO stopalava.webhooks (id, name, url, table_name, events, secret)
      VALUES ('00000000-0000-0000-0000-0000000000aa', 'retention-test', 'https://hooks.example.com/x', 'x', '{INSERT}', 'test-secret')
      ON CONFLICT DO NOTHING;
    INSERT INTO stopalava.webhook_deliveries (webhook_id, event, status, created_at) VALUES
      ('00000000-0000-0000-0000-0000000000aa', '{}', 'delivered', now() - interval '10 days'),
      ('00000000-0000-0000-0000-0000000000aa', '{}', 'dead', now() - interval '9 days'),
      ('00000000-0000-0000-0000-0000000000aa', '{}', 'pending', now() - interval '20 days'),
      ('00000000-0000-0000-0000-0000000000aa', '{}', 'delivered', now() - interval '1 day');
  `);
  const before = (await admin('GET', '/admin/v1/retention')).json();
  const ev = before.policies.find((p: { name: string }) => p.name === 'security_events');
  assert.equal(ev.keep_days, 30);
  assert.equal(ev.archive, true);
  assert.equal(ev.due_for_deletion, 2);

  const run = await admin('POST', '/admin/v1/retention/run');
  assert.equal(run.statusCode, 200, run.body);
  assert.deepEqual(run.json().deleted, { security_events: 2, webhook_deliveries: 2 });
  assert.equal(run.json().error, null);

  const left = await db.query(`SELECT path FROM sentinel.events ORDER BY id`);
  assert.deepEqual(
    left.rows.map((r) => r.path),
    ['/recent'],
  );
  const deliveries = await db.query(`SELECT status FROM stopalava.webhook_deliveries ORDER BY id`);
  assert.deepEqual(
    deliveries.rows.map((r) => r.status),
    ['pending', 'delivered'],
    'pending kept, recent kept',
  );

  const files = readdirSync(archiveDir).filter((f) => f.startsWith('security_events-'));
  assert.equal(files.length, 1);
  const lines = gunzipSync(readFileSync(path.join(archiveDir, files[0])))
    .toString()
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    lines.map((l) => l.path),
    ['/old-1', '/old-2'],
  );
});

test('function versions: every deploy is recorded, with source and settings', async () => {
  const db = s.ctx.db;
  // Recorded by the database itself, whichever way a function is deployed.
  await db.query(
    `INSERT INTO stopalava.functions (name, source, hash) VALUES ('greet', 'Deno.serve(() => new Response("v1"))', 'h1')`,
  );
  await db.query(
    `UPDATE stopalava.functions SET source = 'Deno.serve(() => new Response("v2"))', hash = 'h2', timeout_ms = 5000,
       version = version + 1 WHERE name = 'greet'`,
  );
  await db.query(`UPDATE stopalava.functions SET memory_mb = 256 WHERE name = 'greet'`); // settings only: not a deploy
  const list = await admin('GET', '/admin/v1/functions/greet/versions');
  assert.equal(list.statusCode, 200, list.body);
  assert.deepEqual(
    list.json().map((v: { version: number; current: boolean }) => [v.version, v.current]),
    [
      [2, true],
      [1, false],
    ],
  );
  const v1 = (await admin('GET', '/admin/v1/functions/greet/versions/1')).json();
  assert.match(v1.source, /"v1"/);
  assert.equal(v1.settings.timeout_ms, 10000);
  assert.equal((await admin('GET', '/admin/v1/functions/greet/versions/9')).statusCode, 404);
});

test(
  'function rollback redeploys an earlier version as a new one',
  { skip: !hasDeno && 'Deno is not installed' },
  async () => {
    const src = (n: number) => `Deno.serve(() => new Response("hello v${n}"))`;
    for (const n of [1, 2]) {
      const r = await admin('PUT', '/admin/v1/functions/rollme', { source: src(n), timeout_ms: n === 1 ? 4000 : 8000 });
      assert.equal(r.statusCode, 200, r.body);
    }
    const rb = await admin('POST', '/admin/v1/functions/rollme/versions/1/rollback');
    assert.equal(rb.statusCode, 200, rb.body);
    assert.equal(rb.json().version, 3);
    assert.equal(rb.json().rolled_back_to, 1);
    const fn = (await admin('GET', '/admin/v1/functions/rollme')).json();
    assert.match(fn.source, /hello v1/);
    assert.equal(fn.timeout_ms, 4000);
    const hist = (await admin('GET', '/admin/v1/functions/rollme/versions')).json();
    assert.deepEqual(
      hist.map((v: { version: number }) => v.version),
      [3, 2, 1],
    );
  },
);

test('configuration drift: approve the settings, then a change is reported, in the API and the audit', async () => {
  const first = (await admin('GET', '/admin/v1/security/configuration')).json();
  assert.equal(first.profile, 'standard');
  assert.equal(first.drift, null, 'nothing approved yet');
  assert.equal(first.settings.sentinel_block_score, 5);
  assert.ok(!JSON.stringify(first).includes(s.ctx.cfg.jwtSecret), 'no secrets in the settings');

  assert.equal((await admin('POST', '/admin/v1/security/configuration/approve')).statusCode, 200);
  assert.deepEqual((await admin('GET', '/admin/v1/security/configuration')).json().drift, []);

  const was = s.ctx.cfg.sentinel.blockScore;
  s.ctx.cfg.sentinel.blockScore = 9;
  try {
    const drift = (await admin('GET', '/admin/v1/security/configuration')).json().drift;
    assert.deepEqual(drift, [{ setting: 'sentinel_block_score', approved: 5, current: 9 }]);
    const findings = (await admin('GET', '/sentinel/v1/audit')).json().findings;
    const f = findings.find((x: { id: string }) => x.id === 'config-drift');
    assert.ok(f, 'the posture audit reports drift');
    assert.equal(f.level, 'high');
    assert.match(f.detail, /sentinel_block_score: 5 → 9/);
  } finally {
    s.ctx.cfg.sentinel.blockScore = was;
  }
  const audit = await s.ctx.db.query(
    `SELECT action FROM stopalava.audit_log WHERE action = 'security.baseline.approve'`,
  );
  assert.equal(audit.rowCount, 1);
});
