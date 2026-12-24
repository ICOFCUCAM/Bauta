import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { queueMinute } from '../../src/admin/queue-policies.js';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/**
 * M2.5: a queue's dead-letter setting moves messages read max_reads times without being deleted;
 * messages a reader is working on stay; depth and age are sampled.
 */
let s: Server;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_queue_dead_letter');
  await s.app.ready();
  service = await s.ctx.jwt.serviceKey;
});
after(async () => {
  await s?.close();
});

const call = (method: string, url: string, payload?: object) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: { apikey: service }, remoteAddress: newIp() });

test('settings are checked and audited', async () => {
  assert.equal((await call('POST', '/admin/v1/queues', { name: 'orders' })).statusCode, 201);
  assert.equal((await call('PUT', '/admin/v1/queues/nope/dead-letter', { max_reads: 3 })).statusCode, 404);
  for (const bad of [
    { max_reads: 0 },
    { max_reads: 1.5 },
    { max_reads: 2000 },
    { max_reads: 3, dead_letter_queue: 'orders' },
    { max_reads: 3, dead_letter_queue: 'Bad-Name' },
  ])
    assert.equal((await call('PUT', '/admin/v1/queues/orders/dead-letter', bad)).statusCode, 400, JSON.stringify(bad));
  const set = await call('PUT', '/admin/v1/queues/orders/dead-letter', { max_reads: 2 });
  assert.equal(set.statusCode, 200, set.body);
  assert.equal(set.json().dead_letter_queue, 'orders_dlq');
  const list = (await call('GET', '/admin/v1/queues')).json();
  assert.equal(list.find((q: { queue_name: string }) => q.queue_name === 'orders').dead_letter.max_reads, 2);
  assert.ok(
    list.some((q: { queue_name: string }) => q.queue_name === 'orders_dlq'),
    'the dead-letter queue exists',
  );
  const logged = await s.ctx.db.query(`SELECT detail FROM bauta.audit_log WHERE action = 'queue.dead_letter.set'`);
  assert.equal(logged.rows[0].detail.max_reads, 2);
});

test('a message read max_reads times without a delete moves; one being read and a fresh one stay', async () => {
  const db = s.ctx.db;
  // One after another, so "fails" is the oldest (the one pgmq.read returns first).
  const ids: string[] = [];
  for (const m of [{ n: 'fails' }, { n: 'in-flight' }, { n: 'fresh' }])
    ids.push((await db.query(`SELECT pgmq.send('orders', $1::jsonb) AS id`, [JSON.stringify(m)])).rows[0].id);
  const [a, b, c] = ids;
  // Two consumers read "fails" and give up (visibility timeout 0, no delete).
  for (let i = 0; i < 2; i++) await db.query(`SELECT * FROM pgmq.read('orders', 0, 1)`); // msg a, the oldest
  // "in-flight" read twice too, but the second reader still holds it (60 s visibility timeout).
  await db.query(`UPDATE pgmq.messages SET read_ct = 1 WHERE msg_id = $1`, [b]);
  await db.query(`SELECT * FROM pgmq.read('orders', 0, 0)`);
  const r2 = await db.query(
    `UPDATE pgmq.messages SET read_ct = read_ct + 1, vt = now() + interval '60 seconds' WHERE msg_id = $1 RETURNING read_ct`,
    [b],
  );
  assert.equal(r2.rows[0].read_ct, 2);

  const run = await queueMinute(db);
  assert.deepEqual(run.moved, { orders: 1 });
  const left = (
    await db.query(`SELECT msg_id FROM pgmq.messages WHERE queue_name = 'orders' ORDER BY msg_id`)
  ).rows.map((r) => String(r.msg_id));
  assert.deepEqual(left, [String(b), String(c)]);
  const dl = (await db.query(`SELECT message FROM pgmq.messages WHERE queue_name = 'orders_dlq'`)).rows;
  assert.equal(dl.length, 1);
  assert.deepEqual(dl[0].message.message, { n: 'fails' });
  assert.equal(dl[0].message.queue, 'orders');
  assert.equal(String(dl[0].message.msg_id), String(a));
  assert.equal(dl[0].message.read_ct, 2);
  assert.match(dl[0].message.error, /read 2 times/);

  // Samples: depth and age per queue, with the minute's dead-lettered count.
  const samples = (await call('GET', '/admin/v1/queues/orders/samples')).json();
  assert.equal(samples.length, 1);
  assert.equal(samples[0].depth, 2);
  assert.equal(samples[0].dead_lettered, 1);
  assert.ok(samples[0].oldest_age_secs >= 0);

  // Removing the setting stops the moves.
  assert.equal((await call('PUT', '/admin/v1/queues/orders/dead-letter', { dead_letter: null })).statusCode, 200);
  assert.equal((await call('GET', '/admin/v1/queues/orders/dead-letter')).json(), null);
  await db.query(`UPDATE pgmq.messages SET read_ct = 9, vt = now() WHERE queue_name = 'orders'`);
  assert.deepEqual((await queueMinute(db)).moved, {});
});
