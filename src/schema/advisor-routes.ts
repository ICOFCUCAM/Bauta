import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import type { Advisor } from './advisor.js';
import { RULES, RULE_BY_KIND, typeOf, type AdvisorType } from './lints.js';

/**
 * Advisors (gap batch 3): findings split into Security, Performance and Health with error / warn /
 * info counts, the rule catalogue with per-rule switches and levels, and the Issues inbox that
 * brings advisor findings, firing alerts, Sentinel audit findings and open security incidents
 * together.
 */
export function advisorRoutes(app: FastifyInstance, ctx: Ctx, advisor?: Advisor) {
  const q = async (sql: string, values: unknown[] = []) => (await ctx.db.query(sql, values)).rows;
  const TYPES: AdvisorType[] = ['security', 'performance', 'health'];

  app.get('/admin/v1/advisors', async (req) => {
    await requireService(ctx, req);
    const { type, level } = req.query as { type?: string; level?: string };
    if (type && !TYPES.includes(type as AdvisorType))
      throw new ApiError(400, 'type is security, performance or health');
    let last = (await q(`SELECT * FROM bauta.advisor_runs ORDER BY id DESC LIMIT 1`))[0];
    if (!last && advisor) {
      await advisor.run();
      last = (await q(`SELECT * FROM bauta.advisor_runs ORDER BY id DESC LIMIT 1`))[0];
    }
    const rows = await q(
      `SELECT key, kind, category, level, title, detail, sql, object, first_seen, last_seen, resolved_at, dismissed_at, dismissed_by,
              resolved_at IS NULL AND first_seen > now() - interval '24 hours' AS new
         FROM bauta.advisor_findings
        WHERE resolved_at IS NULL OR resolved_at > now() - interval '7 days'
        ORDER BY resolved_at IS NOT NULL, dismissed_at IS NOT NULL,
                 CASE level WHEN 'error' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END, title`,
    );
    const all = rows.map((f) => {
      const rule = RULE_BY_KIND.get(f.kind);
      return {
        ...f,
        type: typeOf(f.kind, f.category),
        rule_title: rule?.title ?? f.kind,
        rule_description: rule?.description ?? null,
      };
    });
    const counts = Object.fromEntries(
      TYPES.map((t) => {
        const open = all.filter((f) => f.type === t && !f.resolved_at && !f.dismissed_at);
        return [
          t,
          {
            error: open.filter((f) => f.level === 'error').length,
            warn: open.filter((f) => f.level === 'warn').length,
            info: open.filter((f) => f.level === 'info').length,
          },
        ];
      }),
    );
    return {
      last_run: last ?? null,
      counts,
      findings: all.filter((f) => (!type || f.type === type) && (!level || f.level === level)),
    };
  });

  // ------------------------------------------------------------------ rules

  app.get('/admin/v1/advisors/rules', async (req) => {
    await requireService(ctx, req);
    const overrides = new Map((await q(`SELECT * FROM bauta.advisor_rules`)).map((r) => [r.kind, r]));
    const open = new Map(
      (
        await q(
          `SELECT kind, count(*)::int AS n FROM bauta.advisor_findings WHERE resolved_at IS NULL AND dismissed_at IS NULL GROUP BY kind`,
        )
      ).map((r) => [r.kind, r.n as number]),
    );
    return RULES.map((r) => {
      const o = overrides.get(r.kind);
      return {
        ...r,
        default_level: r.level,
        level: o?.level ?? r.level,
        enabled: o?.enabled ?? true,
        changed: Boolean(o),
        updated_at: o?.updated_at ?? null,
        updated_by: o?.updated_by ?? null,
        open_findings: open.get(r.kind) ?? 0,
      };
    });
  });

  /** Turn a rule on or off, or give it another level (null: its default). Applies from the next run. */
  app.put('/admin/v1/advisors/rules/:kind', async (req) => {
    const admin = await requireService(ctx, req);
    const { kind } = req.params as { kind: string };
    const rule = RULE_BY_KIND.get(kind);
    if (!rule) throw new ApiError(404, 'No such rule', 'not_found');
    const b = (req.body ?? {}) as { enabled?: unknown; level?: unknown };
    const enabled = b.enabled === undefined ? true : b.enabled;
    if (typeof enabled !== 'boolean') throw new ApiError(400, 'enabled must be true or false');
    const level = b.level === undefined || b.level === null || b.level === rule.level ? null : b.level;
    if (level !== null && !['error', 'warn', 'info'].includes(level as string))
      throw new ApiError(400, 'level must be error, warn or info');
    const who = req.adminActor?.label ?? String(admin.actor ?? admin.sub ?? admin.role);
    if (enabled && level === null) await q(`DELETE FROM bauta.advisor_rules WHERE kind = $1`, [kind]);
    else
      await q(
        `INSERT INTO bauta.advisor_rules (kind, enabled, level, updated_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (kind) DO UPDATE SET enabled = $2, level = $3, updated_at = now(), updated_by = $4`,
        [kind, enabled, level, who],
      );
    // A rule turned off stops listing its open findings at once; they come back if it is turned on.
    if (!enabled)
      await q(`UPDATE bauta.advisor_findings SET resolved_at = now() WHERE kind = $1 AND resolved_at IS NULL`, [kind]);
    else if (level)
      await q(`UPDATE bauta.advisor_findings SET level = $2 WHERE kind = $1 AND resolved_at IS NULL`, [kind, level]);
    await audit(ctx, req, admin, 'advisor.rule', kind, { enabled, level });
    return { kind, enabled, level: level ?? rule.level };
  });

  // ------------------------------------------------------------------ issues

  /**
   * Everything that needs attention, in one list: open advisor errors and warnings, firing alerts,
   * Sentinel audit findings (critical to medium) and open security incidents; and what was
   * resolved in the last week.
   */
  app.get('/admin/v1/issues', async (req) => {
    await requireService(ctx, req);
    type Issue = {
      id: string;
      source: 'advisor' | 'alert' | 'sentinel_audit' | 'sentinel_incident';
      severity: 'critical' | 'high' | 'medium' | 'low';
      title: string;
      detail: string | null;
      fix: string | null;
      since: Date | string | null;
      resolved_at: Date | null;
      link: string;
    };
    const issues: Issue[] = [];
    for (const f of await q(
      `SELECT key, kind, category, level, title, detail, sql, first_seen, resolved_at FROM bauta.advisor_findings
        WHERE dismissed_at IS NULL AND level IN ('error', 'warn')
          AND (resolved_at IS NULL OR resolved_at > now() - interval '7 days')`,
    ))
      issues.push({
        id: `advisor:${f.key}`,
        source: 'advisor',
        severity: f.level === 'error' ? 'high' : 'medium',
        title: f.title,
        detail: f.detail,
        fix: f.sql,
        since: f.first_seen,
        resolved_at: f.resolved_at,
        link: `#/advisors/~${typeOf(f.kind, f.category)}?key=${encodeURIComponent(f.key)}`,
      });
    for (const i of await q(
      `SELECT id, rule_name, severity, started_at, resolved_at, message FROM bauta.alert_incidents
        WHERE resolved_at IS NULL OR resolved_at > now() - interval '7 days'`,
    ))
      issues.push({
        id: `alert:${i.id}`,
        source: 'alert',
        severity: i.severity === 'critical' ? 'critical' : i.severity === 'warning' ? 'medium' : 'low',
        title: `Alert: ${i.rule_name}`,
        detail: i.message,
        fix: null,
        since: i.started_at,
        resolved_at: i.resolved_at,
        link: '#/observability/~alerts',
      });
    const audit = (await q(`SELECT at, findings FROM sentinel.audit_runs ORDER BY id DESC LIMIT 1`).catch(() => []))[0];
    for (const f of (audit?.findings ?? []) as {
      id: string;
      level: string;
      title: string;
      detail: string;
      fix: string;
    }[])
      if (['critical', 'high', 'medium'].includes(f.level))
        issues.push({
          id: `sentinel_audit:${f.id}`,
          source: 'sentinel_audit',
          severity: f.level as Issue['severity'],
          title: f.title,
          detail: f.detail,
          fix: f.fix,
          since: audit.at,
          resolved_at: null,
          link: '#/security',
        });
    for (const i of await q(
      `SELECT id, title, severity, status, summary, created_at, resolved_at FROM sentinel.incidents
        WHERE status <> 'resolved' OR resolved_at > now() - interval '7 days'`,
    ).catch(() => []))
      issues.push({
        id: `sentinel_incident:${i.id}`,
        source: 'sentinel_incident',
        severity: i.severity >= 5 ? 'critical' : i.severity >= 4 ? 'high' : i.severity >= 3 ? 'medium' : 'low',
        title: `Incident: ${i.title} (${i.status})`,
        detail: i.summary || null,
        fix: null,
        since: i.created_at,
        resolved_at: i.status === 'resolved' ? i.resolved_at : null,
        link: `#/security/~incidents/${i.id}`,
      });
    const rank = { critical: 0, high: 1, medium: 2, low: 3 };
    const sorted = issues.sort(
      (a, b) =>
        Number(Boolean(a.resolved_at)) - Number(Boolean(b.resolved_at)) ||
        rank[a.severity] - rank[b.severity] ||
        String(a.title).localeCompare(String(b.title)),
    );
    const open = sorted.filter((i) => !i.resolved_at);
    return {
      counts: {
        open: open.length,
        critical: open.filter((i) => i.severity === 'critical').length,
        high: open.filter((i) => i.severity === 'high').length,
        medium: open.filter((i) => i.severity === 'medium').length,
        low: open.filter((i) => i.severity === 'low').length,
      },
      open,
      resolved: sorted.filter((i) => i.resolved_at),
    };
  });
}
