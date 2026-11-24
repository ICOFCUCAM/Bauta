import { isIP } from 'node:net';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import type { Claims } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { runCoverage } from './coverage.js';
import type { RuleMode } from './index.js';
import { compileRules, inspect, validateRule, type CompiledRule } from './rules.js';

/**
 * Security operations (design 12): rule stages (observe → enforce → roll back), a simulator that
 * runs a rule over recorded traffic, false-positive exceptions, incidents, exports, posture-score
 * history, rule-feed health and coverage testing. Every route needs a security permission.
 */

const MODES: RuleMode[] = ['observe', 'enforce', 'off'];
const STATUSES = ['open', 'investigating', 'contained', 'resolved'];
const SIMULATE_MAX_ROWS = 50_000;
const EXPORT_MAX_ROWS = 100_000;

const actorOf = (req: FastifyRequest, c: { role?: unknown; sub?: unknown }) =>
  req.adminActor?.label ?? (c.role === 'service_role' ? 'service_role' : String(c.sub ?? 'unknown'));

function csvCell(v: unknown) {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  // Neutralise spreadsheet formulas in exported attacker-controlled text.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function securityOperationsRoutes(app: FastifyInstance, ctx: Ctx) {
  const { sentinel, auditor, db } = ctx;

  const ruleById = (id: string) => sentinel.allRules.find((r) => r.id === id);

  // ------------------------------------------------------------------ rule stages

  app.put('/sentinel/v1/rules/:id/mode', async (req) => {
    const c = await requireService(ctx, req);
    const id = (req.params as { id: string }).id;
    const mode = String((req.body as { mode?: unknown } | undefined)?.mode ?? '') as RuleMode;
    if (!MODES.includes(mode)) throw new ApiError(400, 'mode must be observe, enforce or off');
    if (!ruleById(id)) throw new ApiError(404, 'No rule with that id');
    const previous = sentinel.modeOf(id);
    await db.query(
      `INSERT INTO sentinel.rule_modes (rule_id, mode, previous_mode, changed_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (rule_id) DO UPDATE SET mode = EXCLUDED.mode, previous_mode = EXCLUDED.previous_mode,
         changed_by = EXCLUDED.changed_by, changed_at = now()`,
      [id, mode, previous, actorOf(req, c)],
    );
    await sentinel.operationsChanged();
    await audit(ctx, req, c, 'sentinel.rule.mode', id, { from: previous, to: mode });
    return { rule_id: id, mode, previous_mode: previous };
  });

  /** Put a rule back in the stage it was in before its last change. */
  app.post('/sentinel/v1/rules/:id/rollback', async (req) => {
    const c = await requireService(ctx, req);
    const id = (req.params as { id: string }).id;
    const { rows } = await db.query(`SELECT mode, previous_mode FROM sentinel.rule_modes WHERE rule_id = $1`, [id]);
    if (!rows[0]?.previous_mode)
      throw new ApiError(409, 'This rule has no earlier stage to go back to', 'no_previous_mode');
    await db.query(
      `UPDATE sentinel.rule_modes SET mode = previous_mode, previous_mode = mode, changed_by = $2, changed_at = now()
        WHERE rule_id = $1`,
      [id, actorOf(req, c)],
    );
    await sentinel.operationsChanged();
    await audit(ctx, req, c, 'sentinel.rule.rollback', id, { from: rows[0].mode, to: rows[0].previous_mode });
    return { rule_id: id, mode: rows[0].previous_mode, previous_mode: rows[0].mode };
  });

  /**
   * Run a proposed rule (or an existing one) over the requests recorded in the logs, to see what it
   * would have matched before enforcing it. Request bodies and most headers aren't logged, so only
   * the path, query string and user agent can be replayed.
   */
  app.post('/sentinel/v1/rules/simulate', async (req) => {
    await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    let rule: CompiledRule;
    if (typeof b.rule_id === 'string') {
      const r = ruleById(b.rule_id);
      if (!r) throw new ApiError(404, 'No rule with that id');
      rule = r;
    } else {
      try {
        rule = compileRules([validateRule(b.rule)], 'simulation')[0];
      } catch (e) {
        throw new ApiError(400, (e as Error).message, 'invalid_rule');
      }
    }
    const hours = Math.min(Math.max(Number(b.hours) || 24, 1), 24 * 30);
    const { rows } = await db.query(
      `SELECT at, method, path, status, ip, user_agent FROM stopalava.logs
        WHERE (event = 'http' OR event LIKE 'auth.%') AND at > now() - make_interval(hours => $1)
        ORDER BY id DESC LIMIT $2`,
      [hours, SIMULATE_MAX_ROWS],
    );
    const replayable: string[] = rule.targets.filter((t) => t === 'path' || t === 'query' || t === 'ua');
    const samples: { at: Date; method: string; path: string; status: number; ip: string }[] = [];
    const ips = new Set<string>();
    let count = 0;
    let previouslyAllowed = 0;
    for (const r of rows) {
      const full = String(r.path ?? '');
      const q = full.indexOf('?');
      let query = '';
      if (q >= 0) for (const [k, v] of new URLSearchParams(full.slice(q + 1))) query += `${k}\n${v}\n`;
      const hit = inspect([rule], {
        path: q >= 0 ? full.slice(0, q) : full,
        query,
        ua: String(r.user_agent ?? ''),
        body: '',
        headers: '',
        auth: '',
      });
      if (!hit.length) continue;
      count++;
      if (r.ip) ips.add(r.ip);
      if (r.status && r.status < 400) previouslyAllowed++;
      if (samples.length < 50) samples.push({ at: r.at, method: r.method, path: full, status: r.status, ip: r.ip });
    }
    const total = rows.length;
    return {
      rule_id: rule.id,
      hours,
      requests_checked: total,
      matched: count,
      match_rate: total ? Math.round((count / total) * 10000) / 100 : 0,
      distinct_ips: ips.size,
      previously_allowed: previouslyAllowed,
      would_block_alone: rule.severity >= ctx.cfg.sentinel.blockScore,
      replayed_targets: replayable,
      not_replayable: rule.targets.filter((t) => !replayable.includes(t)),
      samples,
    };
  });

  // ------------------------------------------------------------------ false positives

  app.get('/sentinel/v1/exceptions', async (req) => {
    await requireService(ctx, req);
    const { rows } = await db.query(
      `SELECT e.*, (e.expires_at IS NOT NULL AND e.expires_at <= now()) AS expired
         FROM sentinel.rule_exceptions e ORDER BY id DESC`,
    );
    return rows;
  });

  async function createException(
    req: FastifyRequest,
    c: Claims,
    e: {
      rule_id: string;
      path_prefix?: string | null;
      ip?: string | null;
      note: string;
      expires_in_days?: number;
      from_event?: number;
    },
  ) {
    if (!ruleById(e.rule_id)) throw new ApiError(404, 'No rule with that id');
    if (e.path_prefix && (!e.path_prefix.startsWith('/') || e.path_prefix.length > 300))
      throw new ApiError(400, 'path_prefix must start with / (up to 300 characters)');
    if (e.ip && !isIP(e.ip)) throw new ApiError(400, 'ip must be an IP address');
    if (!e.path_prefix && !e.ip)
      throw new ApiError(
        400,
        'An exception needs a path_prefix or an ip: to stop a rule everywhere, set its mode instead',
        'exception_too_broad',
      );
    if (!e.note?.trim()) throw new ApiError(400, 'note is required: say why this is a false positive');
    const days = e.expires_in_days === undefined ? null : Number(e.expires_in_days);
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 365))
      throw new ApiError(400, 'expires_in_days must be 1 to 365');
    const { rows } = await db.query(
      `INSERT INTO sentinel.rule_exceptions (rule_id, path_prefix, ip, note, from_event, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7::int IS NULL THEN NULL ELSE now() + make_interval(days => $7) END)
       RETURNING *`,
      [
        e.rule_id,
        e.path_prefix ?? null,
        e.ip ?? null,
        e.note.slice(0, 500),
        e.from_event ?? null,
        actorOf(req, c),
        days,
      ],
    );
    await sentinel.operationsChanged();
    await audit(ctx, req, c, 'sentinel.exception.create', String(rows[0].id), rows[0]);
    return rows[0];
  }

  app.post('/sentinel/v1/exceptions', async (req) => {
    const c = await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    return createException(req, c, {
      rule_id: String(b.rule_id ?? ''),
      path_prefix: b.path_prefix ? String(b.path_prefix) : null,
      ip: b.ip ? String(b.ip) : null,
      note: String(b.note ?? ''),
      expires_in_days: b.expires_in_days === undefined ? undefined : Number(b.expires_in_days),
    });
  });

  app.delete('/sentinel/v1/exceptions/:id', async (req, reply) => {
    const c = await requireService(ctx, req);
    const id = (req.params as { id: string }).id;
    const r = await db.query(`DELETE FROM sentinel.rule_exceptions WHERE id::text = $1`, [id]);
    if (!r.rowCount) throw new ApiError(404, 'No exception with that id');
    await sentinel.operationsChanged();
    await audit(ctx, req, c, 'sentinel.exception.delete', id);
    return reply.code(204).send();
  });

  /**
   * Mark an event as a false positive. Optionally add an exception for its rule under its path (or
   * for its IP), and lift a block the false positive caused.
   */
  app.post('/sentinel/v1/events/:id/false-positive', async (req) => {
    const c = await requireService(ctx, req);
    await sentinel.flush();
    const id = (req.params as { id: string }).id;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const { rows } = await db.query(`SELECT * FROM sentinel.events WHERE id::text = $1`, [id]);
    const ev = rows[0];
    if (!ev) throw new ApiError(404, 'No event with that id');
    if (!ev.rule_id) throw new ApiError(400, 'Only events raised by a rule can be marked as false positives');
    const note = String(b.note ?? '').trim();
    if (!note) throw new ApiError(400, 'note is required: say why this is a false positive');
    await db.query(`UPDATE sentinel.events SET false_positive = true WHERE id = $1`, [ev.id]);
    let exception = null;
    if (b.exception === 'path' || b.exception === 'ip') {
      exception = await createException(req, c, {
        rule_id: ev.rule_id,
        path_prefix: b.exception === 'path' ? String(b.path_prefix ?? String(ev.path ?? '/').split('?')[0]) : null,
        ip: b.exception === 'ip' ? ev.ip : null,
        note,
        from_event: Number(ev.id),
        expires_in_days: b.expires_in_days === undefined ? undefined : Number(b.expires_in_days),
      });
    }
    let unblocked = false;
    if (b.unblock === true && ev.ip && ev.ip !== '-' && sentinel.blockedReason(ev.ip)) {
      await sentinel.unblock(ev.ip);
      unblocked = true;
    }
    await audit(ctx, req, c, 'sentinel.false_positive', String(ev.id), {
      rule_id: ev.rule_id,
      note,
      exception: exception?.id ?? null,
      unblocked,
    });
    return { event_id: Number(ev.id), rule_id: ev.rule_id, exception, unblocked };
  });

  // ------------------------------------------------------------------ incidents

  async function attachEvents(incident: number, ids: number[] | null, ip: string | null) {
    await sentinel.flush();
    if (ids?.length)
      await db.query(
        `INSERT INTO sentinel.incident_events (incident_id, event_id, event)
         SELECT $1, e.id, to_jsonb(e) FROM sentinel.events e WHERE e.id = ANY($2) ON CONFLICT DO NOTHING`,
        [incident, ids],
      );
    if (ip)
      await db.query(
        `INSERT INTO sentinel.incident_events (incident_id, event_id, event)
         SELECT $1, e.id, to_jsonb(e) FROM sentinel.events e
          WHERE e.ip = $2 AND e.at > now() - interval '7 days' ORDER BY e.id DESC LIMIT 500
         ON CONFLICT DO NOTHING`,
        [incident, ip],
      );
  }

  const note = (incident: number, author: string, kind: 'note' | 'action' | 'status', body: string) =>
    db.query(`INSERT INTO sentinel.incident_notes (incident_id, author, kind, body) VALUES ($1, $2, $3, $4)`, [
      incident,
      author,
      kind,
      body.slice(0, 5000),
    ]);

  const idList = (v: unknown) =>
    Array.isArray(v)
      ? v
          .map(Number)
          .filter((x) => Number.isInteger(x) && x > 0)
          .slice(0, 1000)
      : null;

  app.get('/sentinel/v1/incidents', async (req) => {
    await requireService(ctx, req);
    const status = (req.query as { status?: string }).status ?? null;
    const { rows } = await db.query(
      `SELECT i.*, (SELECT count(*)::int FROM sentinel.incident_events e WHERE e.incident_id = i.id) AS events,
              (SELECT count(*)::int FROM sentinel.incident_notes n WHERE n.incident_id = i.id) AS notes
         FROM sentinel.incidents i WHERE ($1::text IS NULL OR status = $1) ORDER BY id DESC LIMIT 200`,
      [status],
    );
    return rows;
  });

  app.post('/sentinel/v1/incidents', async (req) => {
    const c = await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const title = String(b.title ?? '').trim();
    if (!title || title.length > 200) throw new ApiError(400, 'title is required (up to 200 characters)');
    const severity = b.severity === undefined ? 3 : Number(b.severity);
    if (!Number.isInteger(severity) || severity < 1 || severity > 5) throw new ApiError(400, 'severity must be 1 to 5');
    const ip = b.ip ? String(b.ip) : null;
    if (ip && !isIP(ip)) throw new ApiError(400, 'ip must be an IP address');
    const who = actorOf(req, c);
    const { rows } = await db.query(
      `INSERT INTO sentinel.incidents (title, severity, summary, created_by) VALUES ($1, $2, $3, $4) RETURNING *`,
      [title, severity, String(b.summary ?? '').slice(0, 5000), who],
    );
    const id = Number(rows[0].id);
    await attachEvents(id, idList(b.event_ids), ip);
    await note(id, who, 'status', `Opened with severity ${severity}`);
    await audit(ctx, req, c, 'sentinel.incident.create', String(id), { title, severity });
    return rows[0];
  });

  async function incident(id: string) {
    const { rows } = await db.query(`SELECT * FROM sentinel.incidents WHERE id::text = $1`, [id]);
    if (!rows[0]) throw new ApiError(404, 'No incident with that id');
    const [events, notes] = await Promise.all([
      db.query(`SELECT event FROM sentinel.incident_events WHERE incident_id = $1 ORDER BY event_id`, [rows[0].id]),
      db.query(`SELECT * FROM sentinel.incident_notes WHERE incident_id = $1 ORDER BY id`, [rows[0].id]),
    ]);
    return { ...rows[0], events: events.rows.map((r) => r.event), notes: notes.rows };
  }

  app.get('/sentinel/v1/incidents/:id', async (req) => {
    await requireService(ctx, req);
    return incident((req.params as { id: string }).id);
  });

  app.patch('/sentinel/v1/incidents/:id', async (req) => {
    const c = await requireService(ctx, req);
    const id = (req.params as { id: string }).id;
    const cur = await incident(id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const who = actorOf(req, c);
    const changes: string[] = [];
    if (b.status !== undefined) {
      if (!STATUSES.includes(String(b.status))) throw new ApiError(400, `status must be one of ${STATUSES.join(', ')}`);
      if (b.status !== cur.status) changes.push(`Status ${cur.status} → ${String(b.status)}`);
    }
    if (b.severity !== undefined) {
      const sv = Number(b.severity);
      if (!Number.isInteger(sv) || sv < 1 || sv > 5) throw new ApiError(400, 'severity must be 1 to 5');
      if (sv !== cur.severity) changes.push(`Severity ${cur.severity} → ${sv}`);
    }
    const { rows } = await db.query(
      `UPDATE sentinel.incidents SET
         status = coalesce($2, status), severity = coalesce($3, severity),
         title = coalesce($4, title), summary = coalesce($5, summary), updated_at = now(),
         resolved_at = CASE WHEN coalesce($2, status) = 'resolved' THEN coalesce(resolved_at, now()) ELSE NULL END
       WHERE id = $1 RETURNING *`,
      [
        cur.id,
        b.status === undefined ? null : String(b.status),
        b.severity === undefined ? null : Number(b.severity),
        b.title === undefined ? null : String(b.title).slice(0, 200),
        b.summary === undefined ? null : String(b.summary).slice(0, 5000),
      ],
    );
    for (const ch of changes) await note(Number(cur.id), who, 'status', ch);
    await audit(ctx, req, c, 'sentinel.incident.update', id, { changes });
    return rows[0];
  });

  app.post('/sentinel/v1/incidents/:id/notes', async (req) => {
    const c = await requireService(ctx, req);
    const cur = await incident((req.params as { id: string }).id);
    const body = String((req.body as { body?: unknown } | undefined)?.body ?? '').trim();
    if (!body) throw new ApiError(400, 'body is required');
    await note(Number(cur.id), actorOf(req, c), 'note', body);
    await db.query(`UPDATE sentinel.incidents SET updated_at = now() WHERE id = $1`, [cur.id]);
    return { ok: true };
  });

  app.post('/sentinel/v1/incidents/:id/events', async (req) => {
    const c = await requireService(ctx, req);
    const cur = await incident((req.params as { id: string }).id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const ip = b.ip ? String(b.ip) : null;
    if (ip && !isIP(ip)) throw new ApiError(400, 'ip must be an IP address');
    await attachEvents(Number(cur.id), idList(b.event_ids), ip);
    await audit(ctx, req, c, 'sentinel.incident.events', String(cur.id), { ip, event_ids: idList(b.event_ids) });
    return { ok: true };
  });

  /** Containment from an incident: block an IP. The action is recorded in the incident's timeline. */
  app.post('/sentinel/v1/incidents/:id/actions', async (req) => {
    const c = await requireService(ctx, req);
    const cur = await incident((req.params as { id: string }).id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (b.action !== 'block_ip') throw new ApiError(400, 'action must be block_ip');
    const ip = String(b.ip ?? '');
    if (!isIP(ip)) throw new ApiError(400, 'ip must be an IP address');
    const seconds = Number(b.seconds ?? 86_400);
    if (!Number.isInteger(seconds) || seconds < 60) throw new ApiError(400, 'seconds must be at least 60');
    await sentinel.block(ip, `incident #${cur.id}: ${cur.title}`.slice(0, 200), seconds);
    await note(Number(cur.id), actorOf(req, c), 'action', `Blocked ${ip} for ${seconds} seconds`);
    await audit(ctx, req, c, 'sentinel.block', ip, { seconds, incident: Number(cur.id) });
    return { blocked: ip, seconds };
  });

  app.get('/sentinel/v1/incidents/:id/export', async (req, reply) => {
    const c = await requireService(ctx, req);
    const inc = await incident((req.params as { id: string }).id);
    await audit(ctx, req, c, 'sentinel.incident.export', String(inc.id));
    return reply
      .header('content-disposition', `attachment; filename="incident-${inc.id}.json"`)
      .send({ exported_at: new Date().toISOString(), incident: inc });
  });

  // ------------------------------------------------------------------ exports

  /** Security events for forensic analysis, as JSON lines or CSV. */
  app.get('/sentinel/v1/events/export', async (req, reply) => {
    const c = await requireService(ctx, req);
    await sentinel.flush();
    const q = req.query as Record<string, string>;
    const format = q.format === 'csv' ? 'csv' : 'jsonl';
    const since = q.since ? new Date(q.since) : null;
    const until = q.until ? new Date(q.until) : null;
    if ((since && isNaN(+since)) || (until && isNaN(+until))) throw new ApiError(400, 'since and until must be dates');
    const { rows } = await db.query(
      `SELECT id, at, ip, kind, rule_id, category, severity, method, path, false_positive, detail FROM sentinel.events
        WHERE ($1::timestamptz IS NULL OR at >= $1) AND ($2::timestamptz IS NULL OR at < $2)
          AND ($3::text IS NULL OR ip = $3) AND ($4::text IS NULL OR kind = $4)
          AND ($5::int IS NULL OR severity >= $5)
        ORDER BY id LIMIT $6`,
      [since, until, q.ip ?? null, q.kind ?? null, q.min_severity ? Number(q.min_severity) : null, EXPORT_MAX_ROWS],
    );
    await audit(ctx, req, c, 'sentinel.events.export', null, {
      format,
      rows: rows.length,
      since,
      until,
      ip: q.ip ?? null,
    });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    reply.header('content-disposition', `attachment; filename="security-events-${stamp}.${format}"`);
    if (format === 'csv') {
      const cols = [
        'id',
        'at',
        'ip',
        'kind',
        'rule_id',
        'category',
        'severity',
        'method',
        'path',
        'false_positive',
        'detail',
      ];
      const lines = [
        cols.join(','),
        ...rows.map((r) => cols.map((k) => csvCell(k === 'at' ? new Date(r.at).toISOString() : r[k])).join(',')),
      ];
      return reply.type('text/csv; charset=utf-8').send(`${lines.join('\n')}\n`);
    }
    return reply
      .type('application/x-ndjson; charset=utf-8')
      .send(rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
  });

  // ------------------------------------------------------------------ audit history, feed, coverage

  app.get('/sentinel/v1/audit/history', async (req) => {
    await requireService(ctx, req);
    const days = Math.min(Math.max(Number((req.query as { days?: string }).days) || 90, 1), 400);
    const { rows } = await db.query(
      `SELECT id, at, score, counts FROM sentinel.audit_runs WHERE at > now() - make_interval(days => $1) ORDER BY at`,
      [days],
    );
    const last = await db.query(`SELECT id, at, score, findings FROM sentinel.audit_runs ORDER BY id DESC LIMIT 2`);
    let changes = null;
    if (last.rows.length === 2) {
      const ids = (r: { findings: { id: string }[] }) => new Set(r.findings.map((f) => f.id));
      const [now, before] = [ids(last.rows[0]), ids(last.rows[1])];
      changes = {
        since: last.rows[1].at,
        new: last.rows[0].findings.filter((f: { id: string }) => !before.has(f.id)),
        resolved: last.rows[1].findings.filter((f: { id: string }) => !now.has(f.id)),
        score_change: last.rows[0].score - last.rows[1].score,
      };
    }
    return { runs: rows, changes, interval_seconds: ctx.cfg.sentinel.auditIntervalSec };
  });

  /** Run the posture audit now and keep the result in the history. */
  app.post('/sentinel/v1/audit/run', async (req) => {
    const c = await requireService(ctx, req);
    const run = await auditor.runAndRecord();
    await audit(ctx, req, c, 'sentinel.audit.run', String(run.id), { score: run.score });
    return run;
  });

  app.get('/sentinel/v1/feed', async (req) => {
    await requireService(ctx, req);
    return sentinel.feedHealth();
  });

  app.get('/sentinel/v1/coverage', async (req) => {
    await requireService(ctx, req);
    return runCoverage(sentinel.allRules, (id) => sentinel.modeOf(id), ctx.cfg.sentinel.blockScore);
  });
}
