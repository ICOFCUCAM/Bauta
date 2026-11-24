import { isIP } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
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
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const ip = String(b.ip ?? '');
    if (!isIP(ip)) throw new ApiError(400, 'ip must be an IPv4 or IPv6 address');
    const seconds = Number(b.seconds ?? 86_400);
    if (!Number.isInteger(seconds) || seconds < 1) throw new ApiError(400, 'seconds must be a positive integer');
    const reason = String(b.reason ?? 'manual block').slice(0, 200);
    await sentinel.block(ip, reason, seconds);
    await audit(ctx, req, admin, 'sentinel.block', ip, { seconds, reason });
    return { blocked: ip, seconds };
  });

  app.delete('/sentinel/v1/blocks/:ip', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const ip = (req.params as { ip: string }).ip;
    await sentinel.unblock(ip);
    await audit(ctx, req, admin, 'sentinel.unblock', ip);
    return reply.code(204).send();
  });

  app.get('/sentinel/v1/rules', async (req) => {
    await requireService(ctx, req);
    const [modes, fp, exc] = await Promise.all([
      db.query(`SELECT rule_id, previous_mode, changed_by, changed_at FROM sentinel.rule_modes`),
      db.query(
        `SELECT rule_id, count(*)::int AS n FROM sentinel.events WHERE false_positive AND rule_id IS NOT NULL GROUP BY rule_id`,
      ),
      db.query(
        `SELECT rule_id, count(*)::int AS n FROM sentinel.rule_exceptions
          WHERE expires_at IS NULL OR expires_at > now() GROUP BY rule_id`,
      ),
    ]);
    const modeInfo = new Map(modes.rows.map((r) => [r.rule_id, r]));
    const fpCount = new Map(fp.rows.map((r) => [r.rule_id, r.n]));
    const excCount = new Map(exc.rows.map((r) => [r.rule_id, r.n]));
    return {
      feed: {
        version: sentinel.feedVersion,
        checked_at: sentinel.feedCheckedAt,
        error: sentinel.feedError,
        health: sentinel.feedHealth(),
      },
      rules: sentinel.allRules.map(({ re: _re, ...r }) => ({
        ...r,
        mode: sentinel.modeOf(r.id),
        previous_mode: modeInfo.get(r.id)?.previous_mode ?? null,
        mode_changed_at: modeInfo.get(r.id)?.changed_at ?? null,
        false_positives: fpCount.get(r.id) ?? 0,
        exceptions: excCount.get(r.id) ?? 0,
      })),
    };
  });

  app.post('/sentinel/v1/rules', async (req) => {
    const admin = await requireService(ctx, req);
    let rule;
    try {
      rule = await sentinel.addCustomRule(req.body);
    } catch (e) {
      throw new ApiError(400, (e as Error).message, 'invalid_rule');
    }
    await audit(ctx, req, admin, 'sentinel.rule.upsert', rule.id, { rule });
    return rule;
  });

  app.delete('/sentinel/v1/rules/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const id = (req.params as { id: string }).id;
    if (!(await sentinel.removeCustomRule(id))) throw new ApiError(404, 'No custom rule with that id');
    await audit(ctx, req, admin, 'sentinel.rule.delete', id);
    return reply.code(204).send();
  });

  app.post('/sentinel/v1/rules/update', async (req) => {
    const admin = await requireService(ctx, req);
    const result = await sentinel.updateFeed();
    await audit(ctx, req, admin, 'sentinel.feed.update', null, result);
    return result;
  });

  /** Append-only trail of administrative actions. */
  app.get('/sentinel/v1/audit-log', async (req) => {
    await requireService(ctx, req);
    const q = req.query as Record<string, string>;
    const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 1000);
    const conds: string[] = [];
    const vals: unknown[] = [];
    if (q.action) {
      vals.push(q.action);
      conds.push(`action = $${vals.length}`);
    }
    if (q.target) {
      vals.push(q.target);
      conds.push(`target = $${vals.length}`);
    }
    vals.push(limit);
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const { rows } = await db.query(
      `SELECT * FROM stopalava.audit_log ${where} ORDER BY id DESC LIMIT $${vals.length}`,
      vals,
    );
    return rows;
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
    // Rules in observe mode are reported but don't count toward the score, as in live traffic.
    const enforced = matches.filter((m) => sentinel.modeOf(m.ruleId) === 'enforce');
    return {
      matches: matches.map((m) => ({ ...m, mode: sentinel.modeOf(m.ruleId) })),
      score: enforced.reduce((n, m) => n + m.severity, 0),
    };
  });
}
