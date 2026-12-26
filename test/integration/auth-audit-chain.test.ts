import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sealAuthAudit } from '../../src/auth/audit-chain.js';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/**
 * The Auth audit trail is append-only and hash-chained (migration 0081): entries get a content hash
 * when written and are chained in order a few seconds later; erasure keeps the chain; retention
 * removes only the oldest chained entries and moves the base; tampering is found.
 */
let s: Server;
let service: string;
const PASSWORD = 'copper meadow lantern 81';

before(async () => {
  s = await freshServer('bauta_test_auth_audit_chain', { AUTH_AUDIT_LOG_RETENTION_DAYS: '30' });
  await s.app.ready();
  service = await s.ctx.jwt.serviceKey;
});
after(async () => {
  delete process.env.AUTH_AUDIT_LOG_RETENTION_DAYS;
  await s?.close();
});

const call = (method: string, url: string, payload?: object, key = service) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: { apikey: key }, remoteAddress: newIp() });
const verify = async () => {
  const r = await call('GET', '/auth/v1/admin/audit/verify');
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};
/** Runs SQL as the owner with the guard off: what someone tampering would have to do. */
async function tamper(sql: string, args: unknown[] = []) {
  const c = await s.ctx.db.pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`ALTER TABLE auth.audit_log_entries DISABLE TRIGGER audit_log_entries_guard`);
    await c.query(sql, args);
    await c.query(`ALTER TABLE auth.audit_log_entries ENABLE TRIGGER audit_log_entries_guard`);
    await c.query('COMMIT');
  } finally {
    c.release();
  }
}

test('entries are chained in order, verify, and can be neither changed nor deleted', async () => {
  const anon = await s.ctx.jwt.anonKey;
  for (const n of [1, 2, 3]) {
    const r = await call('POST', '/auth/v1/signup', { email: `chain${n}@example.com`, password: PASSWORD }, anon);
    assert.equal(r.statusCode, 200, r.body);
  }
  const { rows } = await s.ctx.db.query(`SELECT payload_hash, chain_pos FROM auth.audit_log_entries`);
  assert.ok(rows.length >= 3);
  assert.ok(
    rows.every((r) => /^[0-9a-f]{64}$/.test(r.payload_hash)),
    'a content hash from the start',
  );
  assert.ok(await sealAuthAudit(s.ctx.db));
  const v = await verify();
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(v.entries, rows.length);
  assert.equal(v.unchained, 0);
  assert.equal(v.head.pos, String(rows.length));

  // The application (and anyone using BautaBase's connection) can't rewrite or remove history.
  await assert.rejects(s.ctx.db.query(`UPDATE auth.audit_log_entries SET ip_address = '6.6.6.6'`), /append-only/);
  await assert.rejects(s.ctx.db.query(`DELETE FROM auth.audit_log_entries`), /append-only/);
  await assert.rejects(s.ctx.db.query(`TRUNCATE auth.audit_log_entries`), /append-only/);
  // Nor fake a chain position at insert.
  await s.ctx.db.query(
    `INSERT INTO auth.audit_log_entries (payload, chain_pos, hash) VALUES ('{"action":"x"}', 999, 'forged')`,
  );
  const forged = (
    await s.ctx.db.query(`SELECT chain_pos, hash FROM auth.audit_log_entries WHERE payload->>'action' = 'x'`)
  ).rows[0];
  assert.equal(forged.chain_pos, null);
  assert.equal(forged.hash, null);
  await sealAuthAudit(s.ctx.db);
  assert.equal((await verify()).ok, true);
});

test('erasing a user keeps the chain; the entries read as erased', async () => {
  const { rows } = await s.ctx.db.query(`SELECT id FROM auth.users WHERE email = 'chain1@example.com'`);
  const url = `/admin/v1/auth/users/${rows[0].id}/erase`;
  const plan = (await call('POST', url, { dry_run: true })).json();
  const r = await call('POST', url, { fingerprint: plan.fingerprint, confirm: plan.confirm_with });
  assert.ok(r.statusCode < 300, r.body);
  const v = await verify();
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.ok(v.erased >= 1, JSON.stringify(v));
  const left = await s.ctx.db.query(
    `SELECT count(*)::int AS n FROM auth.audit_log_entries WHERE payload::text LIKE '%chain1@example.com%'`,
  );
  assert.equal(left.rows[0].n, 0);
});

test('tampering is found: a changed entry, a removed one, a dropped end', async () => {
  const pick = async () =>
    (
      await s.ctx.db.query(
        `SELECT id, chain_pos::text AS pos FROM auth.audit_log_entries
          WHERE chain_pos IS NOT NULL AND payload->'traits'->>'erasure_id' IS NULL ORDER BY chain_pos LIMIT 1`,
      )
    ).rows[0];
  const e = await pick();

  // Content changed (with the guard off, as only the database owner could).
  await tamper(`UPDATE auth.audit_log_entries SET ip_address = '6.6.6.6' WHERE id = $1`, [e.id]);
  let v = await verify();
  assert.equal(v.ok, false);
  assert.equal(v.problem.pos, e.pos);
  assert.match(v.problem.reason, /content was changed/);

  // Content and its hash both rewritten: the chain hash no longer matches.
  await tamper(
    `UPDATE auth.audit_log_entries SET payload = '{"action":"rewritten"}', payload_hash = auth.audit_payload_hash('{"action":"rewritten"}', ip_address) WHERE id = $1`,
    [e.id],
  );
  v = await verify();
  assert.equal(v.ok, false);
  assert.match(v.problem.reason, /hash does not match/);

  // An entry removed from the middle.
  await tamper(`DELETE FROM auth.audit_log_entries WHERE id = $1`, [e.id]);
  v = await verify();
  assert.equal(v.ok, false);
  assert.match(v.problem.reason, /missing from the chain/);
});

test('retention removes the oldest chained entries and moves the base; the rest still verifies', async () => {
  // A fresh database for this one: the previous test broke the chain on purpose.
  await s.close();
  s = await freshServer('bauta_test_auth_audit_chain2', { AUTH_AUDIT_LOG_RETENTION_DAYS: '30' });
  await s.app.ready();
  service = await s.ctx.jwt.serviceKey;
  for (let i = 0; i < 6; i++)
    await s.ctx.db.query(`INSERT INTO auth.audit_log_entries (payload, created_at) VALUES ($1, $2)`, [
      JSON.stringify({ action: 'login', i }),
      i < 4 ? `2020-01-0${i + 1}T00:00:00Z` : new Date().toISOString(),
    ]);
  await sealAuthAudit(s.ctx.db);
  assert.equal((await verify()).ok, true);
  const run = (await call('POST', '/admin/v1/retention/run')).json();
  assert.equal(run.error, null, JSON.stringify(run));
  assert.equal(run.deleted.auth_audit, 4);
  const v = await verify();
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(v.entries, 2);
  assert.equal(v.base.pos, '4');

  // Under legal hold nothing is pruned.
  await s.ctx.db.query(`UPDATE bauta.audit_legal_hold SET active = true`);
  const c = await s.ctx.db.pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('bauta.audit_prune', 'auth_retention', true)`);
    await assert.rejects(c.query(`DELETE FROM auth.audit_log_entries WHERE chain_pos = 5`), /legal hold/);
    await c.query('ROLLBACK');
  } finally {
    c.release();
  }
  await s.ctx.db.query(`UPDATE bauta.audit_legal_hold SET active = false`);
  // The newest entry is never deleted, even by retention.
  const c2 = await s.ctx.db.pool.connect();
  try {
    await c2.query('BEGIN');
    await c2.query(`SELECT set_config('bauta.audit_prune', 'auth_retention', true)`);
    await assert.rejects(c2.query(`DELETE FROM auth.audit_log_entries WHERE chain_pos = 6`), /newest entry/);
    await c2.query('ROLLBACK');
  } finally {
    c2.release();
  }

  // Dropping the newest entries is found too (the head remembers where the chain ended).
  await tamper(`DELETE FROM auth.audit_log_entries WHERE chain_pos = 6`);
  const end = await verify();
  assert.equal(end.ok, false);
  assert.match(end.problem.reason, /does not end at its head/);
});
