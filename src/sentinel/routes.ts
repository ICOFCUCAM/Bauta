import { isIP } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { inspect } from './rules.js';

/** Security operations API. Every endpoint requires the service_role key. */
export function sentinelRoutes(app: FastifyInstance, ctx: Ctx) {
  const { sentinel, auditor, db } = ctx;

  app.get('/sentinel/v1/report', async (req) => {
    await requireService(ctx, req);
    const hours = Math.min(Math.max(Number((req.query as Record<string, string>).hours) || 24, 1), 24 * 30);
    return auditor.threatReport(hours);
  });

  app.get('/sentinel/v1/audit', async (req) => {
    await requireService(ctx, req);
    return { checked_at: new Date().toISOString(), findings: await auditor.audit() };
  });

  app.get('/sentinel/v1/events', async (req) => {
    await requireService(ctx, req);
    await sentinel.flush();
    const q = req.query as Record<string, string>;
    const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 1000);
    const conds: string[] = [];
    const vals: unknown[] = [];
    if (q.ip) {
      vals.push(q.ip);
      conds.push(`ip = $${vals.length}`);
    }
    if (q.kind) {
      vals.push(q.kind);
      conds.push(`kind = $${vals.length}`);
    }
    if (q.min_severity) {
      vals.push(Number(q.min_severity));
      conds.push(`severity >= $${vals.length}`);
    }
    vals.push(limit);
    const { rows } = await db.query(
      `SELECT * FROM sentinel.events ${conds.length ? 'WHERE ' + conds.join(' AND ') : ''} ORDER BY id DESC LIMIT $${vals.length}`,
      vals,
    );
    return rows;
  });

  app.get('/sentinel/v1/blocks', async (req) => {
    await requireService(ctx, req);
    return sentinel.listBlocks();
  });

  app.post('/sentinel/v1/blocks', async (req) => {
    await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const ip = String(b.ip ?? '');
    if (!isIP(ip)) throw new ApiError(400, 'ip must be an IPv4 or IPv6 address');
    const seconds = Number(b.seconds ?? 86_400);
    if (!Number.isInteger(seconds) || seconds < 1) throw new ApiError(400, 'seconds must be a positive integer');
    await sentinel.block(ip, String(b.reason ?? 'manual block').slice(0, 200), seconds);
    return { blocked: ip, seconds };
  });

  app.delete('/sentinel/v1/blocks/:ip', async (req, reply) => {
    await requireService(ctx, req);
    await sentinel.unblock((req.params as { ip: string }).ip);
    return reply.code(204).send();
  });

  app.get('/sentinel/v1/rules', async (req) => {
    await requireService(ctx, req);
    return {
      feed: { version: sentinel.feedVersion, checked_at: sentinel.feedCheckedAt, error: sentinel.feedError },
      rules: sentinel.rules.map(({ re: _re, ...r }) => r),
    };
  });

  app.post('/sentinel/v1/rules', async (req) => {
    await requireService(ctx, req);
    try {
      return await sentinel.addCustomRule(req.body);
    } catch (e) {
      throw new ApiError(400, (e as Error).message, 'invalid_rule');
    }
  });

  app.delete('/sentinel/v1/rules/:id', async (req, reply) => {
    await requireService(ctx, req);
    if (!(await sentinel.removeCustomRule((req.params as { id: string }).id)))
      throw new ApiError(404, 'No custom rule with that id');
    return reply.code(204).send();
  });

  app.post('/sentinel/v1/rules/update', async (req) => {
    await requireService(ctx, req);
    return sentinel.updateFeed();
  });

  /** Dry-run: which rules would a payload trigger? Useful for tuning false positives. */
  app.post('/sentinel/v1/test', async (req) => {
    await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const s = (v: unknown) => (typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v));
    const matches = inspect(sentinel.rules, {
      path: s(b.path),
      query: s(b.query),
      body: s(b.body),
      headers: s(b.headers),
      ua: s(b.ua),
      auth: s(b.auth),
    });
    return { matches, score: matches.reduce((n, m) => n + m.severity, 0) };
  });
}
