import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';

/**
 * Vault and queues administration (design 10).
 *
 * Vault secrets are written with bound parameters, so their values never appear in SQL text, the
 * audit log or query statistics, and they are never sent back: only names and descriptions are
 * listed. SQL reads them through vault.decrypted_secrets on Stopalava's connections.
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
    return (await db.query(`SELECT * FROM pgmq.metrics_all()`)).rows;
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
    await audit(ctx, req, admin, 'queue.drop', name);
    return reply.code(204).send();
  });
}
