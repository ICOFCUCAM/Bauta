import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { AuditAnchors } from '../../src/sentinel/audit-anchor.js';
import { AuditSigner } from '../../src/sentinel/audit-proof.js';
import { sealAuthAudit } from '../../src/auth/audit-chain.js';
import { S3Client } from '../../src/storage/s3.js';
import { freshServer } from './helpers.js';
import { startFakeS3, type FakeS3 } from './fake-s3.js';

// M2.9 (D-20): both audit chain heads, signed, written on a schedule to a bucket with S3 Object
// Lock, and both chains checked against the newest anchor read back from the bucket.
let s: Server;
let key: string;
let fake: FakeS3;
let plain: FakeS3;

const ENV_KEYS = [
  'AUDIT_ANCHOR_S3_ENDPOINT',
  'AUDIT_ANCHOR_S3_BUCKET',
  'AUDIT_ANCHOR_S3_ACCESS_KEY_ID',
  'AUDIT_ANCHOR_S3_SECRET_ACCESS_KEY',
  'AUDIT_ANCHOR_S3_PREFIX',
  'AUDIT_ANCHOR_SCHEDULE',
  'AUDIT_ANCHOR_CHECK_SCHEDULE',
];

before(async () => {
  fake = await startFakeS3('anchors', { objectLock: true });
  plain = await startFakeS3('unlocked');
  s = await freshServer('bauta_test_audit_anchors', {
    AUDIT_ANCHOR_S3_ENDPOINT: fake.url,
    AUDIT_ANCHOR_S3_BUCKET: fake.bucket,
    AUDIT_ANCHOR_S3_ACCESS_KEY_ID: fake.accessKeyId,
    AUDIT_ANCHOR_S3_SECRET_ACCESS_KEY: fake.secretAccessKey,
    AUDIT_ANCHOR_S3_PREFIX: 'bauta',
    // Due once now (nothing written yet), then not again during the test.
    AUDIT_ANCHOR_SCHEDULE: '@yearly',
    AUDIT_ANCHOR_CHECK_SCHEDULE: '@yearly',
  });
  key = await s.ctx.jwt.serviceKey;
  // Entries in both chains.
  for (let i = 0; i < 5; i++)
    await s.ctx.db.query(
      `INSERT INTO bauta.audit_log (actor, action, target, detail) VALUES ('t', 'anchor.test', $1, '{}')`,
      [String(i)],
    );
  for (let i = 0; i < 3; i++)
    await s.ctx.db.query(`INSERT INTO auth.audit_log_entries (payload) VALUES ('{"action":"token_refreshed"}')`);
  await sealAuthAudit(s.ctx.db);
});

after(async () => {
  await s.close();
  await fake.close();
  await plain.close();
  for (const k of ENV_KEYS) delete process.env[k];
});

const anchors = () => (s.ctx.auditor as unknown as { anchors: AuditAnchors }).anchors;
const get = (url: string) => s.app.inject({ url, headers: { apikey: key } });
const post = (url: string) => s.app.inject({ method: 'POST', url, headers: { apikey: key } });

/** Change a log the way someone with owner access could: around its append-only trigger. */
async function tamper(table: string, trigger: string, sql: string) {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
    await c.query(sql);
    await c.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
    await c.query('COMMIT');
  } finally {
    await c.end();
  }
}

test('the schedule writes a signed anchor of both chains into the locked bucket, which then refuses changes', async () => {
  await anchors().tick();
  const [w] = await anchors().history(1, 'write');
  assert.equal(w.ok, true, w.error ?? '');
  assert.equal(w.trigger, 'scheduled');
  assert.equal(w.lock_mode, 'COMPLIANCE');
  assert.ok(new Date(w.locked_until!).getTime() > Date.now() + 399 * 86_400_000);
  assert.match(w.object_key!, /^bauta\/audit-anchors\/\d{4}-\d\d-\d\dT[\d-]+Z\.json$/);
  const head = (await s.ctx.db.query(`SELECT last_id::text, hash FROM bauta.audit_chain_head`)).rows[0];
  assert.equal(w.admin_last_id, head.last_id);
  assert.equal(w.admin_hash, head.hash);
  const auth = (await s.ctx.db.query(`SELECT last_pos::text, hash FROM auth.audit_chain_head`)).rows[0];
  assert.equal(w.auth_last_pos, auth.last_pos);
  assert.equal(w.auth_hash, auth.hash);
  // The first check ran before it, with nothing in the bucket yet.
  const [c] = await anchors().history(1, 'check');
  assert.equal(c.ok, null);
  assert.match(c.error!, /No anchor/);

  // The object in the bucket: the signed document, under retention.
  const obj = fake.objects.get(w.object_key!)!;
  assert.equal(obj.lock?.mode, 'COMPLIANCE');
  const doc = JSON.parse(obj.body.toString());
  assert.equal(doc.anchor.kind, 'audit-anchor');
  assert.equal(doc.anchor.admin.hash, head.hash);
  assert.match(doc.signature, /^[A-Za-z0-9_-]{80,}$/);
  // Nobody, the bucket's own keys included, can change or delete it now.
  const client = new S3Client({
    endpoint: fake.url,
    region: 'us-east-1',
    bucket: fake.bucket,
    accessKeyId: fake.accessKeyId,
    secretAccessKey: fake.secretAccessKey,
    forcePathStyle: true,
  });
  await assert.rejects(client.delete(w.object_key!), /AccessDenied/);
  await assert.rejects(client.put(w.object_key!, Buffer.from('{}')), /AccessDenied/);
});

test('checks pass against the newest anchor, and each anchor links to the one before it', async () => {
  const w2 = await post('/sentinel/v1/audit-log/anchors');
  assert.equal(w2.statusCode, 200, w2.body);
  assert.equal(w2.json().ok, true);
  assert.ok(w2.json().detail.previous, 'links to the first anchor');
  const c = await post('/sentinel/v1/audit-log/anchors/check');
  assert.equal(c.statusCode, 200, c.body);
  const check = c.json();
  assert.equal(check.ok, true, JSON.stringify(check.detail));
  assert.equal(check.object_key, w2.json().object_key);
  assert.equal(check.detail.previous, 'links up');
  assert.equal(check.detail.key_current, true);
  assert.ok(check.detail.admin_checked >= 5);
  assert.equal(check.detail.auth_checked, 3);

  const status = (await get('/sentinel/v1/audit-log/anchors')).json();
  assert.equal(status.configured, true);
  assert.equal(status.bucket_object_lock, true);
  assert.equal(status.lock_mode, 'COMPLIANCE');
  assert.equal(status.writes.length, 2);
  assert.match(status.location, /^s3:\/\/anchors\/bauta\/audit-anchors\//);
  // Audited, and shown with every other schedule.
  const acts = (await s.ctx.db.query(`SELECT action FROM bauta.audit_log WHERE action LIKE 'audit.anchor.%'`)).rows;
  assert.deepEqual(acts.map((r) => r.action).sort(), ['audit.anchor.check', 'audit.anchor.write']);
  const sched = (await get('/admin/v1/schedules')).json().schedules;
  assert.ok(sched.some((x: { id: string }) => x.id === 'audit-anchor'));
  assert.ok(sched.some((x: { id: string }) => x.id === 'audit-anchor-check'));
  assert.equal(
    (await s.ctx.auditor.audit()).filter((f) => f.id.startsWith('audit-anchor')).length,
    0,
    'no findings while all is well',
  );
});

test('a rebuilt admin chain passes its own check but not the anchor, and raises a critical finding', async () => {
  // Rewrite an early entry and recompute every hash after it: the chain is consistent again.
  await tamper(
    'bauta.audit_log',
    'audit_log_immutable',
    `DO $$ DECLARE r record; prev text := repeat('0', 64); h text; BEGIN
      UPDATE bauta.audit_log SET target = 'rewritten' WHERE id = (SELECT min(id) FROM bauta.audit_log WHERE action = 'anchor.test');
      FOR r IN SELECT * FROM bauta.audit_log ORDER BY id LOOP
        h := bauta.audit_log_entry_hash(prev, r.id, r.at, r.actor, r.action, r.target, r.ip, r.request_id, r.detail);
        UPDATE bauta.audit_log SET prev_hash = prev, hash = h WHERE id = r.id; prev := h;
      END LOOP;
      UPDATE bauta.audit_chain_head SET hash = prev WHERE one; END $$`,
  );
  assert.equal((await get('/sentinel/v1/audit-log/verify')).json().ok, true, 'the rebuilt chain checks out by itself');
  const c = (await post('/sentinel/v1/audit-log/anchors/check')).json();
  assert.equal(c.ok, false);
  const p = c.detail.problems.find((x: { what: string }) => x.what === 'admin');
  assert.match(p.detail, /no longer has the hash anchored .* the chain was rebuilt/);
  const f = (await s.ctx.auditor.audit()).find((x) => x.id === 'audit-anchor-mismatch');
  assert.ok(f, 'finding raised');
  assert.equal(f.level, 'critical');
});

test('a new anchor written after a rebuild does not hide it; auth entries removed from the end are found', async () => {
  // A valid, signed anchor of the rebuilt admin chain, as someone who also holds the JWT secret
  // could write: the newest anchor now matches, but the older locked ones do not.
  const fresh = (await post('/sentinel/v1/audit-log/anchors')).json();
  assert.equal(fresh.ok, true);
  await tamper(
    'auth.audit_log_entries',
    'audit_log_entries_guard',
    `DO $$ DECLARE last bigint; BEGIN
      SELECT last_pos INTO last FROM auth.audit_chain_head WHERE one;
      DELETE FROM auth.audit_log_entries WHERE chain_pos = last;
      UPDATE auth.audit_chain_head SET last_pos = last - 1,
        hash = (SELECT hash FROM auth.audit_log_entries WHERE chain_pos = last - 1) WHERE one; END $$`,
  );
  const c = (await post('/sentinel/v1/audit-log/anchors/check')).json();
  assert.equal(c.ok, false);
  const probs = c.detail.problems as { what: string; detail: string }[];
  assert.equal(c.object_key, fresh.object_key);
  assert.equal(c.detail.recent_checked, 2, 'the two earlier anchors');
  // From the newest anchor: the auth entry removed from the end.
  assert.ok(probs.some((x) => x.what === 'auth' && /no longer in the trail: entries were removed/.test(x.detail)));
  // From the earlier anchors: the admin rebuild, which the newest anchor alone would not show.
  const admin = probs.filter((x) => x.what === 'admin');
  assert.ok(admin.length >= 1, JSON.stringify(probs));
  assert.ok(admin.every((x) => /the history was rebuilt/.test(x.detail)));
});

test('a forged anchor added to the bucket fails its signature; an unlocked bucket is reported', async () => {
  const signer = new AuditSigner('not-this-installations-secret-0123456789');
  const list = await anchors().list();
  const real = JSON.parse(fake.objects.get(list.at(-1)!)!.body.toString());
  // Someone with the bucket's keys adds a newer anchor that matches the tampered database, with a
  // signature that is not over its contents.
  const forged = { ...real.anchor, created_at: new Date(Date.now() + 60_000).toISOString() };
  const k = `bauta/audit-anchors/${forged.created_at.replace(/[:.]/g, '-')}.json`;
  fake.objects.set(k, {
    body: Buffer.from(JSON.stringify({ anchor: forged, signature: signer.signAnchor(real.anchor) })),
    type: 'application/json',
  });
  const c = (await post('/sentinel/v1/audit-log/anchors/check')).json();
  assert.equal(c.object_key, k);
  const probs = c.detail.problems as { what: string; detail: string }[];
  assert.ok(probs.some((x) => x.what === 'anchor' && /signature does not match/.test(x.detail)));
  assert.ok(probs.some((x) => x.what === 'lock' && /no Object Lock retention/.test(x.detail)));
  fake.objects.delete(k);

  // A bucket without Object Lock: the anchor is written, but the write is reported as not kept.
  const unlocked = new AuditAnchors(
    s.ctx.db,
    new AuditSigner(s.ctx.cfg.jwtSecret),
    () => ({
      ...s.ctx.cfg.auditAnchors,
      target: {
        backend: 's3',
        endpoint: plain.url,
        region: 'us-east-1',
        bucket: plain.bucket,
        accessKeyId: plain.accessKeyId,
        secretAccessKey: plain.secretAccessKey,
        forcePathStyle: true,
        prefix: '',
      },
    }),
    { warn: () => {}, error: () => {} },
  );
  const w = await unlocked.write('manual');
  assert.equal(w.ok, false);
  assert.match(w.error!, /Object Lock is not enabled on the bucket/);
  assert.equal(unlocked.bucketLocked, false);
  const saved = anchors();
  (s.ctx.auditor as unknown as { anchors: AuditAnchors }).anchors = unlocked;
  try {
    const f = (await s.ctx.auditor.audit()).find((x) => x.id === 'audit-anchors-unlocked');
    assert.ok(f, 'finding raised');
  } finally {
    (s.ctx.auditor as unknown as { anchors: AuditAnchors }).anchors = saved;
  }
});
