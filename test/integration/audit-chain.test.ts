import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { auditCommand } from '../../src/cli/audit.js';
import { entryHash, GENESIS, verifyChain } from '../../src/sentinel/audit-chain.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_audit_chain');
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
});

const call = (url: string, key = service) =>
  s.app.inject({ method: 'GET', url, remoteAddress: newIp(), headers: { apikey: key } });

const insert = (actor: string, action: string, detail: Record<string, unknown> = {}) =>
  s.ctx.db.query(`INSERT INTO bauta.audit_log (actor, action, target, detail) VALUES ($1, $2, 't', $3) RETURNING id`, [
    actor,
    action,
    detail,
  ]);

/** Change the log the way someone with owner access could: around the append-only trigger. */
async function tamper(sql: string) {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query('ALTER TABLE bauta.audit_log DISABLE TRIGGER audit_log_immutable');
    await c.query(sql);
    await c.query('ALTER TABLE bauta.audit_log ENABLE TRIGGER audit_log_immutable');
    await c.query('COMMIT');
  } finally {
    await c.end();
  }
}

test('every entry is chained to the one before it, with the hash computed in the database', async () => {
  await insert('a', 'chain.one', { text: 'héllo ✓', n: 1 });
  await insert('b', 'chain.two');
  const { rows } = await s.ctx.db.query(
    `SELECT id::text, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at, actor, action, target, ip,
            request_id, detail::text AS detail, prev_hash, hash FROM bauta.audit_log ORDER BY audit_log.id`,
  );
  assert.ok(rows.length >= 2);
  assert.equal(rows[0].prev_hash, GENESIS);
  for (let i = 0; i < rows.length; i++) {
    if (i) assert.equal(rows[i].prev_hash, rows[i - 1].hash);
    // The same formula, recomputed outside the database.
    assert.equal(rows[i].hash, entryHash(rows[i].prev_hash, rows[i]));
  }
  // A writer can't choose its own hash.
  await s.ctx.db.query(
    `INSERT INTO bauta.audit_log (actor, action, prev_hash, hash) VALUES ('c', 'chain.forged', 'x', 'y')`,
  );
  const forged = (await s.ctx.db.query(`SELECT prev_hash, hash FROM bauta.audit_log ORDER BY id DESC LIMIT 1`)).rows[0];
  assert.notEqual(forged.hash, 'y');
  const head = (await call('/sentinel/v1/audit-log/chain')).json().head;
  assert.equal(head.hash, forged.hash);
  // Entries in the list and the export carry their hashes.
  assert.equal((await call('/sentinel/v1/audit-log?limit=1')).json()[0].hash, forged.hash);
});

test('concurrent writers line up: the chain never forks and ids follow chain order', async () => {
  await Promise.all(Array.from({ length: 40 }, (_, i) => insert(`w${i}`, 'chain.concurrent', { i })));
  // Two transactions that interleave: the second waits for the first, then chains after it.
  const a = await s.ctx.db.pool.connect();
  const b = await s.ctx.db.pool.connect();
  try {
    await a.query('BEGIN');
    await b.query('BEGIN');
    const early = (await b.query(`SELECT nextval(pg_get_serial_sequence('bauta.audit_log', 'id'))`)).rows[0];
    await a.query(`INSERT INTO bauta.audit_log (actor, action) VALUES ('a', 'chain.tx')`);
    const pending = b.query(
      `INSERT INTO bauta.audit_log (id, actor, action) VALUES ($1, 'b', 'chain.tx') RETURNING id`,
      [early.nextval],
    );
    await new Promise((r) => setTimeout(r, 100));
    await a.query('COMMIT');
    const got = (await pending).rows[0];
    await b.query('COMMIT');
    // b's id was taken before a's, so it was replaced to keep chain order.
    assert.ok(BigInt(got.id) > BigInt(early.nextval));
  } finally {
    a.release();
    b.release();
  }
  const r = (await call('/sentinel/v1/audit-log/verify')).json();
  assert.equal(r.ok, true, JSON.stringify(r.broken));
  assert.equal(r.head.last_id, r.last.id);
  assert.equal(r.checked, r.head.entries);
});

test('verification finds a changed entry, a removed entry and removed newest entries', async () => {
  const ok = (await call('/sentinel/v1/audit-log/verify')).json();
  assert.equal(ok.ok, true);
  const anchor = ok.last;

  // An anchor kept elsewhere matches, and a wrong one is reported.
  const good = (await call(`/sentinel/v1/audit-log/verify?anchor_id=${anchor.id}&anchor_hash=${anchor.hash}`)).json();
  assert.equal(good.anchor.ok, true);
  const wrong = (
    await call(`/sentinel/v1/audit-log/verify?anchor_id=${anchor.id}&anchor_hash=${'a'.repeat(64)}`)
  ).json();
  assert.equal(wrong.ok, false);
  assert.equal(wrong.anchor.ok, false);
  assert.equal((await call('/sentinel/v1/audit-log/verify?anchor_id=x&anchor_hash=y')).statusCode, 400);

  const ids = (await s.ctx.db.query(`SELECT id::text FROM bauta.audit_log ORDER BY audit_log.id`)).rows.map(
    (r) => r.id,
  );
  const victim = ids[3];
  await tamper(`UPDATE bauta.audit_log SET detail = '{"i": 999}' WHERE id = ${victim}`);
  let r = (await call('/sentinel/v1/audit-log/verify')).json();
  assert.equal(r.ok, false);
  assert.equal(r.broken.id, victim);
  assert.match(r.broken.reason, /changed/);

  // Recomputing that entry's hash in place moves the break to the next entry.
  await tamper(
    `UPDATE bauta.audit_log SET hash = bauta.audit_log_entry_hash(prev_hash, id, at, actor, action, target, ip, request_id, detail)
      WHERE id = ${victim}`,
  );
  r = (await call('/sentinel/v1/audit-log/verify')).json();
  assert.equal(r.broken.id, ids[4]);
  assert.match(r.broken.reason, /removed or changed/);

  // The CLI reports the same and exits with 1.
  const out: string[] = [];
  const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
  const target = {
    kind: 'remote' as const,
    url: 'http://bauta.test',
    key: service,
    request: async <T>(method: string, path: string) => (await call(path)).json() as T,
  };
  assert.equal(await auditCommand(io, target, 'verify', {}), 1);
  assert.match(out.join('\n'), new RegExp(`broken at entry ${ids[4]}`));
  assert.equal((await verifyChain(s.ctx.db)).ok, false);
});

test('a missing newest entry is detected through the chain head', async () => {
  // An anchor kept outside the database, before someone rebuilds the whole chain to cover their tracks.
  const kept = (await s.ctx.db.query(`SELECT id::text, hash FROM bauta.audit_log ORDER BY audit_log.id DESC LIMIT 1`))
    .rows[0];
  await tamper(`DO $$ DECLARE r record; prev text := repeat('0', 64); h text; BEGIN
    FOR r IN SELECT * FROM bauta.audit_log ORDER BY id LOOP
      h := bauta.audit_log_entry_hash(prev, r.id, r.at, r.actor, r.action, r.target, r.ip, r.request_id, r.detail);
      UPDATE bauta.audit_log SET prev_hash = prev, hash = h WHERE id = r.id; prev := h;
    END LOOP;
    UPDATE bauta.audit_chain_head SET hash = prev WHERE one; END $$`);
  assert.equal((await verifyChain(s.ctx.db)).ok, true);
  // The rebuilt chain is consistent, but the kept anchor shows that history was rewritten.
  const anchored = await verifyChain(s.ctx.db, { anchor: kept });
  assert.equal(anchored.ok, false);
  assert.equal(anchored.anchor?.ok, false);
  const last = (await s.ctx.db.query(`SELECT max(id)::text AS id FROM bauta.audit_log`)).rows[0].id;
  await tamper(`DELETE FROM bauta.audit_log WHERE id = ${last}`);
  const r = await verifyChain(s.ctx.db);
  assert.equal(r.ok, false);
  assert.match(r.broken!.reason, /newest entries were removed/);
  // Removing the first entry is reported too.
  await tamper(`DELETE FROM bauta.audit_log WHERE id = (SELECT min(id) FROM bauta.audit_log)`);
  const first = await verifyChain(s.ctx.db);
  assert.match(first.broken!.reason, /earlier entries were removed/);
});

test('verification needs audit:read', async () => {
  const anon = await s.ctx.jwt.anonKey;
  assert.ok([401, 403].includes((await call('/sentinel/v1/audit-log/verify', anon)).statusCode));
});
