import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { SERVICE_KEY_ACTOR } from '../admin/access.js';
import { ApiError } from '../rest/query.js';
import type { Advisor } from './advisor.js';
import { DB_UNREACHABLE } from './health-lints.js';
import { RULES, RULE_BY_KIND, SCALED_RULES, typeOf, type AdvisorType } from './lints.js';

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
    // The Health tab shows what is failing now: re-check the live rules first (a few quick queries).
    if (type === 'health' && advisor) await advisor.runLive().catch(() => undefined);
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
        // Scaled rules: each finding's own level unless a fixed one is chosen.
        scaled: SCALED_RULES.has(r.kind),
        level_override: o?.level ?? null,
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
    // A fixed level equal to the catalogue's is still an override for a scaled rule.
    const level =
      b.level === undefined || b.level === null || (b.level === rule.level && !SCALED_RULES.has(kind)) ? null : b.level;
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
      source: 'advisor' | 'alert' | 'sentinel_audit' | 'sentinel_incident' | 'licence';
      /** Which kind of problem (gap batch 9): the advisor's type; alerts are health; Sentinel is security. */
      category: AdvisorType;
      severity: 'critical' | 'high' | 'medium' | 'low';
      title: string;
      detail: string | null;
      fix: string | null;
      since: Date | string | null;
      resolved_at: Date | null;
      link: string;
    };
    const issues: Issue[] = [];
    // The database down (or refusing writes): nothing else can be read, the advisor's live view says so.
    const outageIssue = (): Issue | undefined => {
      const o = advisor?.outage();
      return o
        ? {
            id: `advisor:${o.key}`,
            source: 'advisor',
            category: 'health',
            severity: 'critical',
            title: o.title,
            detail: o.detail ?? null,
            fix: null,
            since: o.since,
            resolved_at: null,
            link: '#/advisors/~health',
          }
        : undefined;
    };
    let alertsRule: { enabled: boolean } | undefined;
    try {
      alertsRule = (await q(`SELECT enabled FROM bauta.advisor_rules WHERE kind = 'alerts_firing'`))[0] as
        { enabled: boolean } | undefined;
    } catch (e) {
      advisor?.noteUnreachable(e);
      const o = outageIssue();
      if (!o) throw e;
      return {
        by_category: { security: 0, performance: 0, health: 1 },
        counts: { open: 1, critical: 1, high: 0, medium: 0, low: 0 },
        open: [o],
        resolved: [],
        database_unreachable: true,
      };
    }
    // The database answers again: the live run records the outage and clears it.
    if (advisor?.outage()?.kind === DB_UNREACHABLE) await advisor.runLive().catch(() => undefined);
    const live = outageIssue();
    if (live) issues.push(live);
    // Firing alerts are listed one by one below (source alert); the rule decides whether they show.
    for (const f of await q(
      `SELECT key, kind, category, level, title, detail, sql, first_seen, resolved_at FROM bauta.advisor_findings
        WHERE dismissed_at IS NULL AND level IN ('error', 'warn') AND kind <> 'alerts_firing'
          AND (resolved_at IS NULL OR resolved_at > now() - interval '7 days')`,
    ))
      issues.push({
        id: `advisor:${f.key}`,
        source: 'advisor',
        category: typeOf(f.kind, f.category),
        severity: f.level === 'error' ? 'high' : 'medium',
        title: f.title,
        detail: f.detail,
        fix: f.sql,
        since: f.first_seen,
        resolved_at: f.resolved_at,
        link: `#/advisors/~${typeOf(f.kind, f.category)}?key=${encodeURIComponent(f.key)}`,
      });
    for (const i of alertsRule?.enabled === false
      ? []
      : await q(
          `SELECT id, rule_name, severity, started_at, resolved_at, message FROM bauta.alert_incidents
            WHERE resolved_at IS NULL OR resolved_at > now() - interval '7 days'`,
        ))
      issues.push({
        id: `alert:${i.id}`,
        source: 'alert',
        category: 'health',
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
          category: 'security',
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
        category: 'security',
        severity: i.severity >= 5 ? 'critical' : i.severity >= 4 ? 'high' : i.severity >= 3 ? 'medium' : 'low',
        title: `Incident: ${i.title} (${i.status})`,
        detail: i.summary || null,
        fix: null,
        since: i.created_at,
        resolved_at: i.status === 'resolved' ? i.resolved_at : null,
        link: `#/security/~incidents/${i.id}`,
      });
    // Sentinel and the licence (administrator notification): off without a licence, running on the
    // upgrade bridge or in the licence's grace period, or a licence about to expire.
    const sl = ctx.sentinelLicence?.current;
    if (sl && ctx.cfg.sentinel.enabled && (!sl.active || sl.reason === 'transition' || sl.stops_at)) {
      const daysLeft = sl.stops_at ? Math.ceil((Date.parse(sl.stops_at) - Date.now()) / 86_400_000) : null;
      const soon = daysLeft !== null && daysLeft <= 30;
      if (!sl.active || sl.reason === 'transition' || soon)
        issues.push({
          id: `licence:sentinel_${sl.reason}`,
          source: 'licence',
          category: 'security',
          severity: !sl.active ? 'high' : soon && daysLeft! <= 7 ? 'high' : 'medium',
          title: !sl.active
            ? 'Sentinel is off: no active licence'
            : `Sentinel stops in ${daysLeft} day${daysLeft === 1 ? '' : 's'} without a licence`,
          detail: sl.message,
          fix: 'Activate or renew the licence in Settings → Licence.',
          since: null,
          resolved_at: null,
          link: '#/licence',
        });
    }
    const rank = { critical: 0, high: 1, medium: 2, low: 3 };
    // Sentinel's audit and incidents are for people with Sentinel access (owner, admin, security).
    const seesSentinel = (req.adminActor ?? SERVICE_KEY_ACTOR).permissions.has('sentinel:read');
    const sorted = issues
      .filter((i) => seesSentinel || !i.source.startsWith('sentinel_'))
      .sort(
        (a, b) =>
          Number(Boolean(a.resolved_at)) - Number(Boolean(b.resolved_at)) ||
          rank[a.severity] - rank[b.severity] ||
          String(a.title).localeCompare(String(b.title)),
      );
    const want = String((req.query as { category?: string }).category ?? '');
    if (want && !TYPES.includes(want as AdvisorType))
      throw new ApiError(400, 'category must be security, performance or health');
    const byCategory = Object.fromEntries(
      TYPES.map((t) => [t, sorted.filter((i) => !i.resolved_at && i.category === t).length]),
    );
    const shown = want ? sorted.filter((i) => i.category === want) : sorted;
    const open = shown.filter((i) => !i.resolved_at);
    return {
      by_category: byCategory,
      counts: {
        open: open.length,
        critical: open.filter((i) => i.severity === 'critical').length,
        high: open.filter((i) => i.severity === 'high').length,
        medium: open.filter((i) => i.severity === 'medium').length,
        low: open.filter((i) => i.severity === 'low').length,
      },
      open,
      resolved: shown.filter((i) => i.resolved_at),
    };
  });

  /**
   * One issue with its history (gap batch 9), from any source, also after it was resolved:
   * advisor findings with the runs that saw them, alert incidents with the rule's earlier
   * incidents, Sentinel audit findings with the audits that reported them, and incidents with
   * their timeline.
   */
  app.get('/admin/v1/issues/:id', async (req) => {
    await requireService(ctx, req);
    const raw = (req.params as { id: string }).id;
    const sep = raw.indexOf(':');
    const source = raw.slice(0, sep);
    const ref = raw.slice(sep + 1);
    if (sep < 1 || !ref) throw new ApiError(404, 'No such issue', 'not_found');
    type Event = { at: Date | string; event: string; detail?: string | null };
    const notFound = () => new ApiError(404, 'No such issue', 'not_found');
    if (source.startsWith('sentinel_') && !(req.adminActor ?? SERVICE_KEY_ACTOR).permissions.has('sentinel:read'))
      throw notFound();

    if (source === 'advisor') {
      const [f] = await q(`SELECT * FROM bauta.advisor_findings WHERE key = $1`, [ref]);
      if (!f) throw notFound();
      const rule = RULE_BY_KIND.get(f.kind);
      const end = f.resolved_at ?? f.last_seen;
      const [runs] = await q(
        `SELECT count(*)::int AS n FROM bauta.advisor_runs WHERE at >= $1::timestamptz - interval '1 minute' AND at <= $2::timestamptz + interval '1 minute'`,
        [f.first_seen, end],
      );
      const history: Event[] = [{ at: f.first_seen, event: 'First found' }];
      if (+new Date(f.last_seen) - +new Date(f.first_seen) > 1000)
        history.push({ at: f.last_seen, event: 'Last seen by the advisor' });
      if (f.dismissed_at) history.push({ at: f.dismissed_at, event: 'Dismissed', detail: f.dismissed_by });
      if (f.resolved_at) history.push({ at: f.resolved_at, event: 'Resolved', detail: 'No longer found' });
      return {
        id: raw,
        source,
        category: typeOf(f.kind, f.category),
        severity: f.level === 'error' ? 'high' : f.level === 'warn' ? 'medium' : 'low',
        title: f.title,
        detail: f.detail,
        fix: f.sql,
        object: f.object,
        rule: rule ? { kind: rule.kind, title: rule.title, description: rule.description } : { kind: f.kind },
        first_seen: f.first_seen,
        last_seen: f.last_seen,
        resolved_at: f.resolved_at,
        dismissed_at: f.dismissed_at,
        occurrences: Math.max(1, runs?.n ?? 1),
        history: sortEvents(history),
        link: `#/advisors/~${typeOf(f.kind, f.category)}?key=${encodeURIComponent(f.key)}`,
      };
    }

    if (source === 'alert') {
      if (!/^\d+$/.test(ref)) throw notFound();
      const [i] = await q(`SELECT * FROM bauta.alert_incidents WHERE id = $1`, [ref]);
      if (!i) throw notFound();
      const earlier = await q(
        `SELECT id, started_at, resolved_at, peak_value, message FROM bauta.alert_incidents
          WHERE (rule_id = $1 OR ($1::uuid IS NULL AND rule_name = $2)) ORDER BY started_at DESC LIMIT 50`,
        [i.rule_id, i.rule_name],
      );
      const history: Event[] = [{ at: i.started_at, event: 'Started firing', detail: i.message }];
      if (i.notified_at) history.push({ at: i.notified_at, event: 'Notified' });
      if (i.resolved_at) history.push({ at: i.resolved_at, event: 'Resolved' });
      return {
        id: raw,
        source,
        category: 'health',
        severity: i.severity === 'critical' ? 'critical' : i.severity === 'warning' ? 'medium' : 'low',
        title: `Alert: ${i.rule_name}`,
        detail: i.message,
        fix: null,
        first_seen: i.started_at,
        last_seen: i.resolved_at ?? new Date(),
        resolved_at: i.resolved_at,
        peak_value: i.peak_value,
        last_value: i.last_value,
        occurrences: earlier.length,
        history: sortEvents(history),
        related: earlier.map((e) => ({
          id: `alert:${e.id}`,
          started_at: e.started_at,
          resolved_at: e.resolved_at,
          peak_value: e.peak_value,
          message: e.message,
        })),
        link: '#/observability/~alerts',
      };
    }

    if (source === 'sentinel_audit') {
      const runs = await q(
        `SELECT at, f AS finding FROM sentinel.audit_runs, jsonb_array_elements(findings) f
          WHERE f->>'id' = $1 ORDER BY at DESC LIMIT 200`,
        [ref],
      ).catch(() => []);
      if (!runs.length) throw notFound();
      const [latest] = await q(`SELECT at FROM sentinel.audit_runs ORDER BY id DESC LIMIT 1`);
      const f = runs[0].finding as { id: string; level: string; title: string; detail: string; fix: string };
      const stillThere = +new Date(runs[0].at) >= +new Date(latest.at);
      const first = runs[runs.length - 1].at;
      const history: Event[] = [{ at: first, event: 'First reported by the security audit' }];
      if (runs.length > 1) history.push({ at: runs[0].at, event: 'Last reported' });
      if (!stillThere) history.push({ at: latest.at, event: 'Resolved', detail: 'Not in the latest audit' });
      return {
        id: raw,
        source,
        category: 'security',
        severity: ['critical', 'high', 'medium'].includes(f.level) ? f.level : 'low',
        title: f.title,
        detail: f.detail,
        fix: f.fix,
        first_seen: first,
        last_seen: runs[0].at,
        resolved_at: stillThere ? null : latest.at,
        occurrences: runs.length,
        history: sortEvents(history),
        link: '#/security',
      };
    }

    if (source === 'sentinel_incident') {
      if (!/^\d+$/.test(ref)) throw notFound();
      const [i] = await q(`SELECT * FROM sentinel.incidents WHERE id = $1`, [ref]).catch(() => []);
      if (!i) throw notFound();
      const notes = await q(
        `SELECT at, author, kind, body FROM sentinel.incident_notes WHERE incident_id = $1 ORDER BY at`,
        [ref],
      );
      const [events] = await q(`SELECT count(*)::int AS n FROM sentinel.incident_events WHERE incident_id = $1`, [ref]);
      const history: Event[] = [
        { at: i.created_at, event: 'Opened', detail: i.created_by },
        ...notes.map((n) => ({
          at: n.at,
          event: n.kind === 'status' ? 'Status' : n.kind === 'action' ? 'Action' : 'Note',
          detail: `${n.body}${n.author ? ` (${n.author})` : ''}`,
        })),
      ];
      if (i.resolved_at) history.push({ at: i.resolved_at, event: 'Resolved' });
      return {
        id: raw,
        source,
        category: 'security',
        severity: i.severity >= 5 ? 'critical' : i.severity >= 4 ? 'high' : i.severity >= 3 ? 'medium' : 'low',
        title: `Incident: ${i.title} (${i.status})`,
        detail: i.summary || null,
        fix: null,
        first_seen: i.created_at,
        last_seen: i.updated_at,
        resolved_at: i.status === 'resolved' ? i.resolved_at : null,
        occurrences: events?.n ?? 0,
        history: sortEvents(history),
        link: `#/security/~incidents/${i.id}`,
      };
    }
    throw notFound();
  });
}

function sortEvents<T extends { at: Date | string }>(events: T[]): T[] {
  return events.sort((a, b) => +new Date(a.at) - +new Date(b.at));
}
