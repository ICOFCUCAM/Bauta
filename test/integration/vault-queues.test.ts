import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/** Vault and queues (design 10). */
const DB = 'stopalava_test_vault_queues';
let s: Server;
let service: string;

before(async () => {
  s = await freshServer(DB, { VAULT_KEY: 'test-vault-key-0123456789abcdef' });
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
});

const req = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  s.app.inject({ method, url, headers: { apikey: service }, remoteAddress: newIp(), ...(payload ? { payload } : {}) });

test('vault: secrets are encrypted at rest, readable only through Stopalava, never listed or logged', async () => {
  const c = await req('POST', '/admin/v1/vault', {
    name: 'stripe_key',
    secret: 'sk_live_very_secret',
    description: 'Payments',
  });
  assert.equal(c.statusCode, 201, c.body);
  const id = c.json().id;
  assert.equal((await req('POST', '/admin/v1/vault', { name: 'stripe_key', secret: 'x' })).statusCode, 409);

  const list = (await req('GET', '/admin/v1/vault')).json();
  assert.deepEqual(
    list.map((x: { name: string }) => x.name),
    ['stripe_key'],
  );
  assert.ok(!JSON.stringify(list).includes('sk_live'), 'values are never listed');

  // Stored encrypted.
  const raw = (await s.ctx.db.query(`SELECT encode(secret, 'escape') AS v FROM vault.secrets`)).rows[0].v;
  assert.ok(!raw.includes('sk_live'));
  // SQL on Stopalava's connections can read it (e.g. a function using an API key) ...
  const dec = (await s.ctx.db.query(`SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'stripe_key'`))
    .rows[0];
  assert.equal(dec.decrypted_secret, 'sk_live_very_secret');
  // ... a direct connection without the key can't.
  const direct = new pg.Client({ connectionString: s.ctx.cfg.databaseUrl });
  await direct.connect();
  await assert.rejects(
    direct.query(`SELECT decrypted_secret FROM vault.decrypted_secrets`),
    /only be read through Stopalava/,
  );
  await direct.end();
  // API users can't reach the vault at all.
  const anon = await s.ctx.jwt.anonKey;
  const viaRest = await s.app.inject({
    method: 'GET',
    url: '/rest/v1/decrypted_secrets',
    headers: { apikey: anon, 'accept-profile': 'vault' },
    remoteAddress: newIp(),
  });
  assert.equal(viaRest.statusCode, 406);

  assert.equal((await req('PATCH', `/admin/v1/vault/${id}`, { secret: 'sk_live_rotated' })).statusCode, 200);
  assert.equal(
    (await s.ctx.db.query(`SELECT decrypted_secret FROM vault.decrypted_secrets`)).rows[0].decrypted_secret,
    'sk_live_rotated',
  );
  const audit = await s.ctx.db.query(
    `SELECT action, target, detail FROM stopalava.audit_log WHERE action LIKE 'vault.%' ORDER BY id`,
  );
  assert.deepEqual(
    audit.rows.map((r) => r.action),
    ['vault.create', 'vault.update'],
  );
  assert.ok(!JSON.stringify(audit.rows).includes('sk_live'), 'values are never audited');
  assert.equal((await req('DELETE', `/admin/v1/vault/${id}`)).statusCode, 204);
  assert.equal((await req('DELETE', `/admin/v1/vault/${id}`)).statusCode, 404);

  // Platform schemas: not in the user's schema snapshot.
  const snap = (await req('GET', '/admin/v1/database/snapshot')).json();
  assert.ok(!snap.tables.some((t: { schema: string }) => ['vault', 'pgmq'].includes(t.schema)));
});

test('queues: pgmq-compatible send, read with visibility timeout, pop, archive, metrics', async () => {
  assert.equal((await req('POST', '/admin/v1/queues', { name: 'emails' })).statusCode, 201);
  assert.equal((await req('POST', '/admin/v1/queues', { name: 'Bad Name' })).statusCode, 400);
  for (const n of [1, 2, 3])
    assert.equal((await req('POST', '/admin/v1/queues/emails/send', { message: { n } })).statusCode, 200);
  const q = (sql: string, v: unknown[] = []) => s.ctx.db.query(sql, v).then((r) => r.rows);

  // Two readers get different messages (SKIP LOCKED), and read ones are hidden for vt seconds.
  const a = await q(`SELECT * FROM pgmq.read('emails', 30, 2)`);
  assert.deepEqual(
    a.map((m) => m.message.n),
    [1, 2],
  );
  assert.equal(a[0].read_ct, 1);
  const b = await q(`SELECT * FROM pgmq.read('emails', 30, 2)`);
  assert.deepEqual(
    b.map((m) => m.message.n),
    [3],
  );
  assert.equal((await q(`SELECT * FROM pgmq.read('emails', 30, 2)`)).length, 0);

  assert.deepEqual(await q(`SELECT pgmq.archive('emails', $1) AS ok`, [a[0].msg_id]), [{ ok: true }]);
  assert.deepEqual(await q(`SELECT pgmq.delete('emails', $1) AS ok`, [a[1].msg_id]), [{ ok: true }]);
  assert.deepEqual(await q(`SELECT pgmq.delete('emails', $1) AS ok`, [a[1].msg_id]), [{ ok: false }]);
  const m = (await req('GET', '/admin/v1/queues')).json()[0];
  assert.equal(m.queue_name, 'emails');
  assert.equal(Number(m.queue_length), 1);
  assert.equal(Number(m.total_messages), 2, 'waiting + archived');

  // Delayed messages and pop.
  await q(`SELECT pgmq.send('emails', '{"later": true}', 60)`);
  const peek = (await req('GET', '/admin/v1/queues/emails/messages')).json();
  assert.deepEqual(
    peek.map((x: { visible: boolean }) => x.visible),
    [false, false],
  );
  await q(`UPDATE pgmq.messages SET vt = now() WHERE queue_name = 'emails'`);
  assert.equal((await q(`SELECT * FROM pgmq.pop('emails')`))[0].message.n, 3);
  assert.equal((await q(`SELECT count(*)::int AS n FROM pgmq.messages`))[0].n, 1);

  // Supabase's client wrappers, and errors.
  assert.equal((await q(`SELECT * FROM pgmq_public.send('emails', '{"x": 1}')`)).length, 1);
  await assert.rejects(q(`SELECT pgmq.send('nope', '{}')`), /queue "nope" does not exist/);
  assert.equal((await req('POST', '/admin/v1/queues/nope/send', { message: 1 })).statusCode, 404);
  assert.equal((await req('POST', '/admin/v1/queues/emails/purge')).json().deleted, 2);
  assert.equal((await req('DELETE', '/admin/v1/queues/emails')).statusCode, 204);
  assert.equal((await req('GET', '/admin/v1/queues')).json().length, 0);
  // Only the service role can use queues by default.
  await assert.rejects(q(`SET LOCAL ROLE authenticated; SELECT pgmq.list_queues()`), /permission denied/);
});
