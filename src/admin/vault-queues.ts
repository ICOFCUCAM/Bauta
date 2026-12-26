import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { listPolicies, QUEUE_NAME } from './queue-policies.js';
import { ApiError } from '../rest/query.js';

/**
 * Vault and queues administration (design 10).
 *
 * Vault secrets are written with bound parameters, so their values never appear in SQL text, the
 * audit log or query statistics, and they are never sent back: only names and descriptions are
 * listed. SQL reads them through vault.decrypted_secrets on BautaBase's connections.
 */
export function vaultQueueRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const QUEUE = /^[a-z_][a-z0-9_]{0,47}$/;

  const hasSchema = async (name: string) =>
    Boolean((await db.query(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [name])).rowCount);
  const needVault = async () => {
    if (!(await hasSchema('vault')))
      throw new ApiError(
        501,
        'The vault needs the pgcrypto extension (PostgreSQL contrib), which this server does not have',
        'vault_unavailable',
      );
  };
  const needQueues = async () => {
    if (!(await hasSchema('pgmq'))) throw new ApiError(501, 'Queues are not installed', 'queues_unavailable');
  };

  // ------------------------------------------------------------------ vault

  app.get('/admin/v1/vault', async (req) => {
    await requireService(ctx, req);
    await needVault();
    return (
      await db.query(
        `SELECT id, name, description, created_at, updated_at FROM vault.secrets ORDER BY name NULLS LAST, created_at`,
      )
    ).rows;
  });

  app.post('/admin/v1/vault', async (req, reply) => {
    const admin = await requireService(ctx, req);
    await needVault();
    const b = (req.body ?? {}) as { name?: unknown; secret?: unknown; description?: unknown };
    if (typeof b.name !== 'string' || !/^[A-Za-z0-9_.-]{1,200}$/.test(b.name))
      throw new ApiError(400, 'name: letters, digits, _ . - (up to 200)');
    if (typeof b.secret !== 'string' || !b.secret) throw new ApiError(400, 'secret is required');
    if (b.secret.length > 65_536) throw new ApiError(413, 'secret is too large');
    try {
      const id = (
        await db.query(`SELECT vault.create_secret($1, $2, $3) AS id`, [
          b.secret,
          b.name,
          typeof b.description === 'string' ? b.description : null,
        ])
      ).rows[0].id;
      await audit(ctx, req, admin, 'vault.create', b.name);
      return reply.code(201).send({ id, name: b.name });
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw new ApiError(409, `A secret named ${b.name} exists`, 'exists');
      throw e;
    }
  });

  app.patch('/admin/v1/vault/:id', async (req) => {
    const admin = await requireService(ctx, req);
    await needVault();
    const { id } = req.params as { id: string };
    if (!UUID.test(id)) throw new ApiError(404, 'No such secret', 'not_found');
    const b = (req.body ?? {}) as { secret?: unknown; description?: unknown };
    if (b.secret !== undefined && (typeof b.secret !== 'string' || !b.secret))
      throw new ApiError(400, 'secret must be text');
    const exists = await db.query(`SELECT name FROM vault.secrets WHERE id = $1`, [id]);
    if (!exists.rowCount) throw new ApiError(404, 'No such secret', 'not_found');
    await db.query(`SELECT vault.update_secret($1, $2, NULL, $3)`, [
      id,
      typeof b.secret === 'string' ? b.secret : null,
      typeof b.description === 'string' ? b.description : null,
    ]);
    await audit(ctx, req, admin, 'vault.update', exists.rows[0].name ?? id, { secret_changed: b.secret !== undefined });
    return { id };
  });

  app.delete('/admin/v1/vault/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    await needVault();
    const { id } = req.params as { id: string };
    if (!UUID.test(id)) throw new ApiError(404, 'No such secret', 'not_found');
    const r = await db.query(`DELETE FROM vault.secrets WHERE id = $1 RETURNING name`, [id]);
    if (!r.rowCount) throw new ApiError(404, 'No such secret', 'not_found');
    await audit(ctx, req, admin, 'vault.delete', r.rows[0].name ?? id);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------------ queues

  app.get('/admin/v1/queues', async (req) => {
    await requireService(ctx, req);
    await needQueues();
    const policies = new Map((await listPolicies(db)).map((x) => [x.queue_name, x]));
    return (await db.query(`SELECT * FROM pgmq.metrics_all()`)).rows.map((r) => ({
      ...r,
      dead_letter: policies.get(r.queue_name) ?? null,
    }));
  });

  app.post('/admin/v1/queues', async (req, reply) => {
    const admin = await requireService(ctx, req);
    await needQueues();
    const name = String(((req.body ?? {}) as { name?: unknown }).name ?? '');
    if (!QUEUE.test(name))
      throw new ApiError(400, 'name: lowercase letters, digits and _, starting with a letter or _ (up to 48)');
    await db.query(`SELECT pgmq.create($1)`, [name]);
    await audit(ctx, req, admin, 'queue.create', name);
    return reply.code(201).send({ queue_name: name });
  });

  const queueName = (req: { params: unknown }) => {
    const { name } = req.params as { name: string };
    if (!QUEUE.test(name)) throw new ApiError(404, 'No such queue', 'not_found');
    return name;
  };
  const mapMissing = (e: unknown) => {
    if ((e as { code?: string }).code === '42P01') throw new ApiError(404, (e as Error).message, 'not_found');
    throw e;
  };

  /** The waiting messages, without changing them (no visibility timeout). */
  app.get('/admin/v1/queues/:name/messages', async (req) => {
    await requireService(ctx, req);
    await needQueues();
    const name = queueName(req);
    const limit = Math.min(Math.max(Number((req.query as { limit?: string }).limit) || 20, 1), 200);
    if (!(await db.query(`SELECT 1 FROM pgmq.queues WHERE queue_name = $1`, [name])).rowCount)
      throw new ApiError(404, 'No such queue', 'not_found');
    return (
      await db.query(
        `SELECT msg_id, read_ct, enqueued_at, vt, vt <= now() AS visible, message FROM pgmq.messages WHERE queue_name = $1 ORDER BY msg_id LIMIT $2`,
        [name, limit],
      )
    ).rows;
  });

  app.post('/admin/v1/queues/:name/send', async (req) => {
    const admin = await requireService(ctx, req);
    await needQueues();
    const name = queueName(req);
    const b = (req.body ?? {}) as { message?: unknown; delay?: unknown };
    const delay = Math.max(0, Math.min(Number(b.delay) || 0, 86_400 * 7));
    const id = (await db
      .query(`SELECT pgmq.send($1, $2::jsonb, $3) AS id`, [name, JSON.stringify(b.message ?? null), delay])
      .catch(mapMissing))!.rows[0].id;
    await audit(ctx, req, admin, 'queue.send', name);
    return { msg_id: id };
  });

  app.post('/admin/v1/queues/:name/purge', async (req) => {
    const admin = await requireService(ctx, req);
    await needQueues();
    const name = queueName(req);
    const n = (await db.query(`SELECT pgmq.purge_queue($1) AS n`, [name]).catch(mapMissing))!.rows[0].n;
    await audit(ctx, req, admin, 'queue.purge', name, { deleted: Number(n) });
    return { deleted: Number(n) };
  });

  app.delete('/admin/v1/queues/:name', async (req, reply) => {
    const admin = await requireService(ctx, req);
    await needQueues();
    const name = queueName(req);
    const ok = (await db.query(`SELECT pgmq.drop_queue($1) AS ok`, [name])).rows[0].ok;
    if (!ok) throw new ApiError(404, 'No such queue', 'not_found');
    await db.query(`DELETE FROM bauta.queue_policies WHERE queue_name = $1`, [name]);
    await audit(ctx, req, admin, 'queue.drop', name);
    return reply.code(204).send();
  });

  // Dead-letter settings (M2.5): after max_reads reads without a delete, a message moves to the
  // dead-letter queue (checked every minute). PUT {max_reads, dead_letter_queue?} or {dead_letter: null}.
  app.get('/admin/v1/queues/:name/dead-letter', async (req) => {
    await requireService(ctx, req);
    await needQueues();
    const name = queueName(req);
    return (await listPolicies(db)).find((x) => x.queue_name === name) ?? null;
  });

  app.put('/admin/v1/queues/:name/dead-letter', async (req) => {
    const admin = await requireService(ctx, req);
    await needQueues();
    const name = queueName(req);
    const exists = await db.query(`SELECT 1 FROM pgmq.metrics($1)`, [name]).catch(mapMissing);
    if (!exists?.rowCount) throw new ApiError(404, 'No such queue', 'not_found');
    const b = (req.body ?? {}) as { max_reads?: unknown; dead_letter_queue?: unknown; dead_letter?: unknown };
    if (b.dead_letter === null) {
      await db.query(`DELETE FROM bauta.queue_policies WHERE queue_name = $1`, [name]);
      await audit(ctx, req, admin, 'queue.dead_letter.remove', name);
      return null;
    }
    const max = Number(b.max_reads);
    if (!Number.isInteger(max) || max < 1 || max > 1000)
      throw new ApiError(400, 'max_reads must be a whole number from 1 to 1000');
    const dlq = b.dead_letter_queue === undefined ? `${name}_dlq` : String(b.dead_letter_queue);
    if (!QUEUE_NAME.test(dlq))
      throw new ApiError(
        400,
        b.dead_letter_queue === undefined
          ? 'The queue name is too long for the default dead-letter queue: set dead_letter_queue'
          : 'dead_letter_queue must be a queue name',
      );
    if (dlq === name) throw new ApiError(400, 'dead_letter_queue must differ from the queue');
    await db.query(`SELECT pgmq.create($1)`, [dlq]);
    await db.query(
      `INSERT INTO bauta.queue_policies (queue_name, max_reads, dead_letter_queue, updated_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (queue_name) DO UPDATE SET max_reads = $2, dead_letter_queue = $3, updated_by = $4, updated_at = now()`,
      [name, max, dlq, (admin.actor as string | undefined) ?? admin.sub ?? admin.role],
    );
    await audit(ctx, req, admin, 'queue.dead_letter.set', name, { max_reads: max, dead_letter_queue: dlq });
    return (await listPolicies(db)).find((x) => x.queue_name === name);
  });

  /** Depth, oldest message's age and dead-lettered count per minute, up to 14 days back. */
  app.get('/admin/v1/queues/:name/samples', async (req) => {
    await requireService(ctx, req);
    await needQueues();
    const name = queueName(req);
    const hours = Math.max(1, Math.min(Number((req.query as { hours?: string }).hours) || 24, 24 * 14));
    return (
      await db.query(
        `SELECT at, depth::int, oldest_age_secs, dead_lettered FROM bauta.queue_samples
          WHERE queue_name = $1 AND at > now() - make_interval(hours => $2) ORDER BY at`,
        [name, hours],
      )
    ).rows;
  });
}
