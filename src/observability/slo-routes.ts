import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import type { Claims } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import type { SloService } from './slos.js';

const actor = (c: Claims) => String((c.actor as string | undefined) ?? c.sub ?? c.role);
const idOf = (req: { params: unknown }) => {
  const id = (req.params as { id: string }).id;
  if (!/^\d{1,18}$/.test(id)) throw new ApiError(400, 'An incident id is a number');
  return id;
};

/** SLOs and error budgets (M3.1), and incident handling: acknowledge, assign, notes, resolve. */
export function sloRoutes(app: FastifyInstance, ctx: Ctx, slos: SloService) {
  const db = ctx.db;

  app.get('/admin/v1/slos', async (req) => {
    await requireService(ctx, req);
    const list = await slos.list();
    return Promise.all(list.map(async (s) => ({ ...s, status: await slos.status(s) })));
  });

  app.get('/admin/v1/slos/:id', async (req) => {
    await requireService(ctx, req);
    const s = await slos.get((req.params as { id: string }).id);
    const hours = Number((req.query as { hours?: string }).hours) || 24 * 7;
    return { ...s, status: await slos.status(s), samples: await slos.samples(s, hours) };
  });

  app.post('/admin/v1/slos', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const s = await slos.create((req.body ?? {}) as Record<string, unknown>);
    await audit(ctx, req, claims, 'slo.create', s.name, { kind: s.kind, objective: s.objective });
    return reply.code(201).send({ ...s, status: await slos.status(s) });
  });

  app.patch('/admin/v1/slos/:id', async (req) => {
    const claims = await requireService(ctx, req);
    const s = await slos.update((req.params as { id: string }).id, (req.body ?? {}) as Record<string, unknown>);
    await audit(ctx, req, claims, 'slo.update', s.name, { ...(req.body as object) });
    return { ...s, status: await slos.status(s) };
  });

  app.delete('/admin/v1/slos/:id', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const s = await slos.remove((req.params as { id: string }).id);
    await audit(ctx, req, claims, 'slo.delete', s.name);
    return reply.code(204).send();
  });

  /**
   * The two burn-rate rules the SRE workbook recommends for a 30-day budget: 14.4× over an hour
   * (2% of the budget in an hour: page) and 6× over six hours (5% in six hours: ticket).
   */
  app.post('/admin/v1/slos/:id/burn-alerts', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const s = await slos.get((req.params as { id: string }).id);
    const b = (req.body ?? {}) as { channels?: unknown };
    const channels = Array.isArray(b.channels) ? b.channels.map(String) : [];
    const made = [];
    for (const [suffix, window, threshold, severity] of [
      ['fast burn', 60, 14.4, 'critical'],
      ['slow burn', 360, 6, 'warning'],
    ] as const) {
      const name = `${s.name}: ${suffix}`;
      const r = await db.query(
        `INSERT INTO bauta.alert_rules (name, kind, params, threshold, window_min, severity, channels, runbook_url)
         SELECT $1, 'slo_burn_rate', $2, $3, $4, $5, $6::uuid[], $7
          WHERE NOT EXISTS (SELECT 1 FROM bauta.alert_rules WHERE name = $1) RETURNING *`,
        [name, JSON.stringify({ slo: s.id }), threshold, window, severity, channels, s.runbook_url],
      );
      if (r.rows[0]) made.push(r.rows[0]);
    }
    await audit(ctx, req, claims, 'slo.burn_alerts', s.name, { rules: made.length });
    return reply.code(201).send(made);
  });

  // ------------------------------------------------------------------ silences (M3.3)

  app.get('/admin/v1/alerts/silences', async (req) => {
    await requireService(ctx, req);
    const all = (req.query as { all?: string }).all === 'true';
    return (
      await db.query(
        `SELECT s.*, r.name AS rule_name, s.starts_at <= now() AND s.ends_at > now() AS active
           FROM bauta.alert_silences s LEFT JOIN bauta.alert_rules r ON r.id = s.rule_id
          WHERE $1 OR s.ends_at > now() ORDER BY s.ends_at DESC LIMIT 200`,
        [all],
      )
    ).rows;
  });

  app.post('/admin/v1/alerts/silences', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const ruleId = b.rule_id ?? null;
    if (ruleId !== null && (typeof ruleId !== 'string' || !/^[0-9a-f-]{36}$/i.test(ruleId)))
      throw new ApiError(400, 'rule_id must be a rule id (or null for every rule)');
    const severity = b.severity ?? null;
    if (severity !== null && !['info', 'warning', 'critical'].includes(String(severity)))
      throw new ApiError(400, 'severity must be info, warning or critical (or null for every severity)');
    const starts = b.starts_at === undefined ? new Date() : new Date(String(b.starts_at));
    const ends =
      b.ends_at !== undefined
        ? new Date(String(b.ends_at))
        : new Date(starts.getTime() + Number(b.duration_minutes ?? NaN) * 60_000);
    if (Number.isNaN(starts.getTime()) || Number.isNaN(ends.getTime()))
      throw new ApiError(400, 'Give ends_at (a time) or duration_minutes, and optionally starts_at');
    if (ends <= starts) throw new ApiError(400, 'A silence must end after it starts');
    if (ends.getTime() - starts.getTime() > 30 * 86_400_000)
      throw new ApiError(400, 'A silence lasts at most 30 days: turn the rule off instead');
    const reason = String(b.reason ?? '').trim();
    if (!reason || reason.length > 500) throw new ApiError(400, 'reason is required (at most 500 characters)');
    if (ruleId && !(await db.query(`SELECT 1 FROM bauta.alert_rules WHERE id = $1`, [ruleId])).rowCount)
      throw new ApiError(404, 'No such alert rule');
    const r = await db.query(
      `INSERT INTO bauta.alert_silences (rule_id, severity, starts_at, ends_at, reason, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [ruleId, severity, starts, ends, reason, actor(claims)],
    );
    await audit(ctx, req, claims, 'alert.silence', r.rows[0].id, { rule_id: ruleId, severity, ends_at: ends, reason });
    return reply.code(201).send(r.rows[0]);
  });

  /** End a silence now (it stays in the history). */
  app.delete('/admin/v1/alerts/silences/:id', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const id = (req.params as { id: string }).id;
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(400, 'A silence id is a uuid');
    const r = await db.query(
      `UPDATE bauta.alert_silences SET ends_at = greatest(starts_at + interval '1 millisecond', least(ends_at, now()))
        WHERE id = $1 RETURNING id`,
      [id],
    );
    if (!r.rowCount) throw new ApiError(404, 'No such silence');
    await audit(ctx, req, claims, 'alert.unsilence', id);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------------ incidents

  const incident = async (id: string) => {
    const r = await db.query(`SELECT * FROM bauta.alert_incidents WHERE id = $1`, [id]);
    if (!r.rows[0]) throw new ApiError(404, 'No such incident', 'incident_not_found');
    return r.rows[0];
  };

  app.get('/admin/v1/alerts/incidents/:id', async (req) => {
    await requireService(ctx, req);
    const i = await incident(idOf(req));
    const rule = i.rule_id
      ? ((
          await db.query(
            `SELECT id, name, kind, params, threshold, window_min, runbook_url FROM bauta.alert_rules WHERE id = $1`,
            [i.rule_id],
          )
        ).rows[0] ?? null)
      : null;
    return { ...i, rule };
  });

  app.post('/admin/v1/alerts/incidents/:id/acknowledge', async (req) => {
    const claims = await requireService(ctx, req);
    const id = idOf(req);
    await incident(id);
    const r = await db.query(
      `UPDATE bauta.alert_incidents SET acknowledged_at = coalesce(acknowledged_at, now()),
              acknowledged_by = coalesce(acknowledged_by, $2), assignee = coalesce(assignee, $2)
        WHERE id = $1 RETURNING *`,
      [id, actor(claims)],
    );
    await audit(ctx, req, claims, 'incident.acknowledge', id);
    return r.rows[0];
  });

  app.patch('/admin/v1/alerts/incidents/:id', async (req) => {
    const claims = await requireService(ctx, req);
    const id = idOf(req);
    await incident(id);
    const b = (req.body ?? {}) as { assignee?: unknown; runbook_url?: unknown };
    const sets: string[] = [];
    const vals: unknown[] = [id];
    if (b.assignee !== undefined) {
      if (b.assignee !== null && (typeof b.assignee !== 'string' || !b.assignee.trim() || b.assignee.length > 200))
        throw new ApiError(400, 'assignee must be a name or e-mail (or null)');
      vals.push(b.assignee === null ? null : String(b.assignee).trim());
      sets.push(`assignee = $${vals.length}`);
    }
    if (b.runbook_url !== undefined) {
      if (b.runbook_url !== null && (typeof b.runbook_url !== 'string' || !/^https?:\/\/\S+$/.test(b.runbook_url)))
        throw new ApiError(400, 'runbook_url must be an http(s) URL');
      vals.push(b.runbook_url);
      sets.push(`runbook_url = $${vals.length}`);
    }
    if (!sets.length) throw new ApiError(400, 'Nothing to change: send assignee or runbook_url');
    const r = await db.query(`UPDATE bauta.alert_incidents SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, vals);
    await audit(ctx, req, claims, 'incident.update', id, { ...(b as object) });
    return r.rows[0];
  });

  app.post('/admin/v1/alerts/incidents/:id/notes', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const id = idOf(req);
    await incident(id);
    const text = (req.body as { text?: unknown } | undefined)?.text;
    if (typeof text !== 'string' || !text.trim() || text.length > 5000)
      throw new ApiError(400, 'text is required (at most 5,000 characters)');
    const note = { at: new Date().toISOString(), by: actor(claims), text: text.trim() };
    const r = await db.query(
      `UPDATE bauta.alert_incidents SET notes = notes || jsonb_build_array($2::jsonb) WHERE id = $1 RETURNING *`,
      [id, JSON.stringify(note)],
    );
    await audit(ctx, req, claims, 'incident.note', id);
    return reply.code(201).send(r.rows[0]);
  });

  /** Close an incident by hand. If its rule still fires at the next check, a new incident opens. */
  app.post('/admin/v1/alerts/incidents/:id/resolve', async (req) => {
    const claims = await requireService(ctx, req);
    const id = idOf(req);
    const i = await incident(id);
    if (i.resolved_at) throw new ApiError(409, 'The incident is already resolved', 'incident_resolved');
    const r = await db.query(
      `UPDATE bauta.alert_incidents SET resolved_at = now(), resolved_by = $2 WHERE id = $1 RETURNING *`,
      [id, actor(claims)],
    );
    await audit(ctx, req, claims, 'incident.resolve', id);
    return r.rows[0];
  });
}
