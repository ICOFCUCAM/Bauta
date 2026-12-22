import { isIP } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { chainHead, verifyChain } from './audit-chain.js';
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
  /**
   * Audit log search (gap batch 7): by actor, action (exact, or a prefix with *), target, free
   * text over all of them and the detail, and a time window. Pages go backwards with `before`
   * (the last id seen).
   */
  function auditQuery(q: Record<string, string | undefined>, max: number) {
    const conds: string[] = [];
    const vals: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      vals.push(v);
      conds.push(sql.replaceAll('$?', `$${vals.length}`));
    };
    if (q.action) {
      if (q.action.endsWith('*')) add(`starts_with(action, $?)`, q.action.slice(0, -1));
      else add(`action = $?`, q.action);
    }
    if (q.actor) add(`actor = $?`, q.actor);
    if (q.target) add(`target = $?`, q.target);
    if (q.q) {
      const like = `%${q.q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
      add(`(action ILIKE $? OR actor ILIKE $? OR coalesce(target, '') ILIKE $? OR detail::text ILIKE $?)`, like);
    }
    const time = (v: string, name: string) => {
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) throw new ApiError(400, `${name} must be a date or time`);
      return d.toISOString();
    };
    if (q.from) add(`at >= $?`, time(q.from, 'from'));
    if (q.to) add(`at < $?`, time(q.to, 'to'));
    if (q.before) {
      if (!/^\d{1,18}$/.test(q.before)) throw new ApiError(400, 'before must be an entry id');
      add(`id < $?::bigint`, q.before);
    }
    const limit = Math.min(Math.max(Number(q.limit) || 100, 1), max);
    vals.push(limit);
    return {
      sql: `SELECT id, at, actor, action, target, ip, request_id, detail, prev_hash, hash FROM bauta.audit_log
             ${conds.length ? 'WHERE ' + conds.join(' AND ') : ''} ORDER BY id DESC LIMIT $${vals.length}`,
      vals,
    };
  }

  app.get('/sentinel/v1/audit-log', async (req) => {
    await requireService(ctx, req);
    const { sql, vals } = auditQuery(req.query as Record<string, string>, 1000);
    return (await db.query(sql, vals)).rows;
  });

  /** The actions and actors that appear in the log, for filter pickers. */
  app.get('/sentinel/v1/audit-log/facets', async (req) => {
    await requireService(ctx, req);
    const [actions, actors] = await Promise.all([
      db.query(`SELECT action, count(*)::int AS n FROM bauta.audit_log GROUP BY action ORDER BY action LIMIT 500`),
      db.query(
        `SELECT actor, count(*)::int AS n FROM bauta.audit_log WHERE at > now() - interval '90 days'
          GROUP BY actor ORDER BY n DESC LIMIT 200`,
      ),
    ]);
    return { actions: actions.rows, actors: actors.rows };
  });

  /** The newest entry of the hash chain: its id and hash are an anchor to keep outside the database. */
  app.get('/sentinel/v1/audit-log/chain', async (req) => {
    await requireService(ctx, req);
    return { head: await chainHead(db) };
  });

  /**
   * Recompute every entry's hash, oldest first, and report the first one that doesn't fit the
   * chain. With anchor_id and anchor_hash (kept from a drain, an export or an earlier check), also
   * confirm that entry still has that hash.
   */
  app.get('/sentinel/v1/audit-log/verify', async (req) => {
    await requireService(ctx, req);
    const q = req.query as Record<string, string | undefined>;
    let anchor: { id: string; hash: string } | undefined;
    if (q.anchor_id || q.anchor_hash) {
      if (!/^\d{1,18}$/.test(q.anchor_id ?? '')) throw new ApiError(400, 'anchor_id must be an entry id');
      if (!/^[0-9a-f]{64}$/i.test(q.anchor_hash ?? ''))
        throw new ApiError(400, 'anchor_hash must be a SHA-256 hash (64 hex characters)');
      anchor = { id: String(BigInt(q.anchor_id!)), hash: q.anchor_hash!.toLowerCase() };
    }
    return verifyChain(db, { anchor });
  });

  /** Download matching entries (up to 50,000) as CSV or JSON lines. The export is itself audited. */
  app.get('/sentinel/v1/audit-log/export', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const q = req.query as Record<string, string>;
    const format = q.format ?? 'csv';
    if (format !== 'csv' && format !== 'json') throw new ApiError(400, 'format must be csv or json');
    const { sql, vals } = auditQuery({ ...q, limit: q.limit ?? '50000' }, 50_000);
    const { rows } = await db.query(sql, vals);
    await audit(ctx, req, claims, 'audit_log.export', null, {
      format,
      rows: rows.length,
      filters: Object.fromEntries(Object.entries(q).filter(([k]) => k !== 'format')),
    });
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const ext = format === 'csv' ? 'csv' : 'jsonl';
    reply.header('content-disposition', `attachment; filename="audit-log-${stamp}.${ext}"`);
    if (format === 'json') {
      reply.type('application/x-ndjson');
      return rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
    }
    // Cells that start with = + - @ are prefixed with ' so spreadsheets don't run them as formulas.
    const cell = (v: unknown) => {
      let t =
        v === null || v === undefined
          ? ''
          : v instanceof Date
            ? v.toISOString()
            : typeof v === 'object'
              ? JSON.stringify(v)
              : String(v);
      if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
      return /[",\n\r]/.test(t) ? `"${t.replaceAll('"', '""')}"` : t;
    };
    const cols = ['id', 'at', 'actor', 'action', 'target', 'ip', 'request_id', 'detail', 'prev_hash', 'hash'];
    reply.type('text/csv; charset=utf-8');
    return [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';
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
