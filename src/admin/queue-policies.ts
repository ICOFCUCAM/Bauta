import type { Database } from '../db/index.js';

/**
 * Dead-letter settings and samples per queue (M2.5, migration 0082).
 *
 * Consumers read queues straight through pgmq's SQL API, so a failed consumer is visible only as a
 * message read again and again: each read raises read_ct and hides it for the read's visibility
 * timeout, and a consumer that succeeded would have deleted it. Every minute, a message whose
 * read_ct reached the queue's max_reads and whose visibility timeout has run out (so no reader is
 * working on it now) moves to the dead-letter queue, wrapped with its queue, id, read count and
 * time, and is deleted from its own queue in the same transaction.
 */
export const QUEUE_NAME = /^[a-z_][a-z0-9_]{0,47}$/;

export interface QueuePolicy {
  queue_name: string;
  max_reads: number;
  dead_letter_queue: string;
  updated_at?: string;
  updated_by?: string | null;
}

/** The table holding a queue's messages: BautaBase's own pgmq (one table) or the pgmq extension (one per queue). */
async function messageTable(db: Database, queue: string): Promise<{ from: string; where: string }> {
  const shim = await db.query(`SELECT to_regclass('pgmq.messages') IS NOT NULL AS shim`);
  if (shim.rows[0].shim) return { from: 'pgmq.messages', where: `queue_name = '${queue}' AND` };
  return { from: `pgmq."q_${queue}"`, where: '' };
}

export async function listPolicies(db: Database): Promise<QueuePolicy[]> {
  const { rows } = await db.query(
    `SELECT queue_name, max_reads, dead_letter_queue, updated_at, updated_by FROM bauta.queue_policies ORDER BY 1`,
  );
  return rows;
}

/** Move the messages that were read max_reads times and are visible again. Returns how many per queue. */
export async function sweepDeadLetters(db: Database, limit = 500): Promise<Record<string, number>> {
  const moved: Record<string, number> = {};
  for (const p of await listPolicies(db)) {
    if (!QUEUE_NAME.test(p.queue_name) || !QUEUE_NAME.test(p.dead_letter_queue)) continue;
    const exists = await db.query(`SELECT 1 FROM pgmq.metrics($1)`, [p.queue_name]).catch(() => null);
    if (!exists?.rowCount) continue;
    const t = await messageTable(db, p.queue_name);
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT pgmq.create($1)`, [p.dead_letter_queue]);
      // Rows locked so a reader can't take one while it moves; SKIP LOCKED leaves the ones being read.
      const { rows } = await c.query(
        `SELECT msg_id, read_ct, enqueued_at, message FROM ${t.from}
          WHERE ${t.where} read_ct >= $1 AND vt <= now()
          ORDER BY msg_id LIMIT ${Math.max(1, Math.min(limit, 5000))} FOR UPDATE SKIP LOCKED`,
        [p.max_reads],
      );
      for (const r of rows) {
        await c.query(
          `SELECT pgmq.send($1, jsonb_build_object('message', $3::jsonb, 'queue', $2::text, 'msg_id', $4::bigint,
                    'read_ct', $5::int, 'enqueued_at', $6::timestamptz, 'error', $7::text, 'failed_at', now())),
                  pgmq.delete($2, $4::bigint)`,
          [
            p.dead_letter_queue,
            p.queue_name,
            JSON.stringify(r.message),
            r.msg_id,
            r.read_ct,
            r.enqueued_at,
            `read ${r.read_ct} times without being deleted (max_reads ${p.max_reads})`,
          ],
        );
      }
      await c.query('COMMIT');
      if (rows.length) moved[p.queue_name] = rows.length;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }
  return moved;
}

/** One sample per queue: depth, oldest message's age, and how many were dead-lettered since the last. */
export async function sampleQueues(db: Database, deadLettered: Record<string, number> = {}) {
  const has = await db.query(`SELECT to_regprocedure('pgmq.metrics_all()') IS NOT NULL AS ok`);
  if (!has.rows[0].ok) return 0;
  const { rows } = await db.query(`SELECT queue_name, queue_length, oldest_msg_age_sec FROM pgmq.metrics_all()`);
  for (const r of rows)
    await db.query(
      `INSERT INTO bauta.queue_samples (queue_name, depth, oldest_age_secs, dead_lettered) VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING`,
      [r.queue_name, r.queue_length, r.oldest_msg_age_sec, deadLettered[r.queue_name] ?? 0],
    );
  await db.query(`DELETE FROM bauta.queue_samples WHERE at < now() - interval '14 days'`);
  return rows.length;
}

/** Sweep, then sample: the minute's job, on one server. */
export async function queueMinute(db: Database) {
  const has = await db.query(`SELECT to_regnamespace('pgmq') IS NOT NULL AS ok`);
  if (!has.rows[0].ok) return { moved: {}, sampled: 0 };
  const moved = await sweepDeadLetters(db);
  const sampled = await sampleQueues(db, moved);
  return { moved, sampled };
}
