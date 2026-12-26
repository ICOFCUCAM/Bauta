import { SERVICE_KEY_ACTOR } from '../admin/access.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { cliReference } from '../cli/help.js';
import { randomBytes } from 'node:crypto';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { AlertEngine, CHANNEL_KINDS, RULE_KINDS, type AlertRule } from './alerts.js';
import {
  authDashboard,
  serviceKpis,
  databaseDashboard,
  functionsDashboard,
  infraDashboard,
  storageDashboard,
  metricSeries,
  overview,
  parseRange,
  realtimeDashboard,
  serviceDashboard,
  usageReport,
  webhooksDashboard,
} from './analytics.js';
import { supportBundle } from './bundle.js';
import { DRAIN_KINDS, DRAIN_SOURCES, type DrainShipper } from './drains.js';
import { exportLogs, logHistogram, searchLogs, traceView, type LogFilter } from './explorer.js';
import { capacity, topology, type TopologyProbes } from './command.js';
import { indexAdvisor } from './indexes.js';
import { healthReport, performanceAdvisor, statusPage, type HealthInputs } from './health.js';
import { LEVELS } from './telemetry.js';

const SERVICES = ['api', 'auth', 'storage', 'realtime', 'functions', 'admin', 'security', 'webhooks', 'system'];
/** Every service that writes to the unified log, for drain filters. */
const LOG_SERVICES = [...SERVICES, 'postgres', 'pipelines', 'replicas', 'pooler', 'custom'];
const uuid = (raw: unknown, what = 'id') => {
  const v = String(raw);
  if (!/^[0-9a-f-]{36}$/.test(v)) throw new ApiError(400, `Invalid ${what}`);
  return v;
};

export interface ObservabilityDeps {
  alerts: AlertEngine;
  drains: DrainShipper;
  health: HealthInputs;
  ready: () => Promise<Record<string, boolean>>;
  diagnostics: () => Promise<unknown>;
  nodeId: string;
  allowPrivate: boolean;
  /** What the topology map asks the running server (command.ts). */
  probes: TopologyProbes;
}

export function observabilityRoutes(app: FastifyInstance, ctx: Ctx, deps: ObservabilityDeps) {
  const { db, cfg } = ctx;
  const production = cfg.env === 'production';
  const range = (req: FastifyRequest) => parseRange(req.query as Record<string, unknown>);

  // ------------------------------------------------------------------ logs and traces

  app.get('/admin/v1/logs', async (req) => {
    await requireService(ctx, req);
    return searchLogs(db, req.query as LogFilter);
  });

  app.get('/admin/v1/logs/histogram', async (req) => {
    await requireService(ctx, req);
    const r = range(req);
    const q = req.query as LogFilter;
    return logHistogram(
      db,
      { ...q, since: q.since ?? r.from.toISOString(), until: q.until ?? r.to.toISOString() },
      r.step,
    );
  });

  app.get('/admin/v1/logs/export', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const q = req.query as LogFilter & { format?: string };
    const format = q.format === 'ndjson' ? 'ndjson' : 'csv';
    await audit(ctx, req, admin, 'logs.export', null, { ...q });
    return reply
      .type(format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson')
      .header('Content-Disposition', `attachment; filename="bauta-logs.${format}"`)
      .send(await exportLogs(db, q, format));
  });

  app.get('/admin/v1/traces/:id', async (req) => {
    await requireService(ctx, req);
    return traceView(db, (req.params as { id: string }).id);
  });

  // ------------------------------------------------------------------ dashboards

  app.get('/admin/v1/observability/overview', async (req) => {
    await requireService(ctx, req);
    return overview(db, range(req));
  });

  // The Overview's service tiles (M4.4): functions, realtime, events, sign-ins, database health.
  app.get('/admin/v1/observability/kpis', async (req) => {
    await requireService(ctx, req);
    return serviceKpis(db, range(req));
  });

  app.get('/admin/v1/observability/services/:service', async (req) => {
    await requireService(ctx, req);
    const s = (req.params as { service: string }).service;
    if (!SERVICES.includes(s)) throw new ApiError(400, `service must be one of ${SERVICES.join(', ')}`);
    return serviceDashboard(db, range(req), s);
  });

  const views = {
    auth: authDashboard,
    database: databaseDashboard,
    functions: functionsDashboard,
    realtime: realtimeDashboard,
    webhooks: webhooksDashboard,
    infrastructure: infraDashboard,
    storage: storageDashboard,
  };
  for (const [name, fn] of Object.entries(views))
    app.get(`/admin/v1/observability/${name}`, async (req) => {
      await requireService(ctx, req);
      return fn(db, range(req));
    });

  // Workload index advisor (phase C1): measured index suggestions.
  // A GET never builds an index (M6.2): it measures with hypopg's hypothetical indexes when the
  // extension is installed, and otherwise suggests without measuring. Trial indexes, which lock
  // writes to the table while they build, are only built for a POST.
  const hypopg = async () =>
    (await db.query(`SELECT 1 FROM pg_extension WHERE extname = 'hypopg'`).catch(() => ({ rowCount: 0 }))).rowCount ===
    1;
  app.get('/admin/v1/advisors/indexes', async (req) => {
    await requireService(ctx, req);
    return indexAdvisor(db, { measure: (await hypopg()) ? 'hypothetical' : 'none' });
  });
  app.post('/admin/v1/advisors/indexes', async (req) => {
    await requireService(ctx, req);
    const b = (req.body ?? {}) as { query?: unknown; measure?: unknown };
    const q = b.query;
    if (q === undefined && b.measure === true)
      return indexAdvisor(db, { measure: (await hypopg()) ? 'hypothetical' : 'trial' });
    if (typeof q !== 'string' || !q.trim() || q.length > 100_000)
      throw new ApiError(400, 'query must be the SELECT statement to analyse, or send measure: true for the workload');
    return indexAdvisor(db, { query: q, measure: (await hypopg()) ? 'hypothetical' : 'trial' });
  });
  app.get('/admin/v1/observability/performance', async (req) => {
    await requireService(ctx, req);
    return performanceAdvisor(db);
  });

  /** Metrics API: any sampled metric as a time series. */
  app.get('/admin/v1/observability/metrics', async (req) => {
    await requireService(ctx, req);
    const q = req.query as { name?: string; by_node?: string; agg?: string; labels?: string };
    if (!q.name) {
      return (
        await db.query(
          `SELECT name, count(DISTINCT node)::int AS sources, max(at) AS last_at FROM bauta.metric_points
            WHERE at > now() - interval '1 day' GROUP BY 1 ORDER BY 1`,
        )
      ).rows;
    }
    let labels: Record<string, string> | undefined;
    if (q.labels) {
      try {
        labels = JSON.parse(q.labels);
      } catch {
        throw new ApiError(400, 'labels must be JSON, e.g. {"dir":"storage"}');
      }
    }
    const agg = q.agg === 'max' || q.agg === 'sum' ? q.agg : 'avg';
    return {
      name: q.name,
      range: range(req),
      points: await metricSeries(db, range(req), q.name, { byNode: q.by_node === 'true', agg, labels }),
    };
  });

  app.get('/admin/v1/health', async (req) => {
    await requireService(ctx, req);
    return healthReport(db, deps.health);
  });

  /** The CLI's command reference, from the same text `bauta help` prints (Studio's CLI page). */
  app.get('/admin/v1/cli', async (req) => {
    await requireService(ctx, req);
    return cliReference();
  });

  /** A live map of this installation: each part with its measured status and traffic. */
  app.get('/admin/v1/topology', async (req) => {
    await requireService(ctx, req);
    const perms = (req.adminActor ?? SERVICE_KEY_ACTOR).permissions;
    return topology(db, cfg, deps.probes, { sentinel: perms.has('sentinel:read'), opalava: perms.has('opalava:read') });
  });

  /** Capacity forecasts from the stored metric history. */
  app.get('/admin/v1/capacity', async (req) => {
    await requireService(ctx, req);
    return capacity(db, cfg);
  });

  app.get('/admin/v1/usage', async (req) => {
    await requireService(ctx, req);
    return usageReport(db, (req.query as { month?: string }).month);
  });

  app.get('/admin/v1/support-bundle', async (req, reply) => {
    const admin = await requireService(ctx, req);
    await audit(ctx, req, admin, 'support_bundle.create', null);
    const gz = await supportBundle(db, cfg, {
      diagnostics: deps.diagnostics,
      health: () => healthReport(db, deps.health),
      nodeId: deps.nodeId,
    });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
    return reply
      .type('application/gzip')
      .header('Content-Disposition', `attachment; filename="bauta-support-${stamp}.tar.gz"`)
      .send(gz);
  });

  // ------------------------------------------------------------------ alerts

  app.get('/admin/v1/alerts/kinds', async (req) => {
    await requireService(ctx, req);
    return { rules: RULE_KINDS, channels: CHANNEL_KINDS };
  });

  const parseRule = (b: Record<string, unknown>, partial: boolean) => {
    const out: Record<string, unknown> = {};
    if (!partial || b.name !== undefined) {
      if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 100)
        throw new ApiError(400, 'name is required');
      out.name = b.name.trim();
    }
    if (!partial || b.kind !== undefined) {
      if (!RULE_KINDS[String(b.kind)])
        throw new ApiError(400, `kind must be one of ${Object.keys(RULE_KINDS).join(', ')}`);
      out.kind = b.kind;
    }
    if (!partial || b.threshold !== undefined) {
      const t = Number(b.threshold);
      if (!Number.isFinite(t)) throw new ApiError(400, 'threshold must be a number');
      out.threshold = t;
    }
    if (b.window_min !== undefined) {
      const w = Number(b.window_min);
      if (!Number.isInteger(w) || w < 1 || w > 1440) throw new ApiError(400, 'window_min must be 1 to 1440');
      out.window_min = w;
    }
    if (b.severity !== undefined) {
      if (!['info', 'warning', 'critical'].includes(String(b.severity)))
        throw new ApiError(400, 'severity must be info, warning or critical');
      out.severity = b.severity;
    }
    if (b.params !== undefined) {
      if (typeof b.params !== 'object' || b.params === null || Array.isArray(b.params))
        throw new ApiError(400, 'params must be an object');
      const p = b.params as Record<string, unknown>;
      for (const [k, v] of Object.entries(p))
        if (
          ![
            'service',
            'min_requests',
            'min_severity',
            'function',
            'level',
            'event',
            'direction',
            'action',
            'actor',
            'target',
            'slo',
            'source',
            'queue',
            'workflow',
            'min_runs',
          ].includes(k) ||
          (typeof v !== 'string' && typeof v !== 'number')
        )
          throw new ApiError(400, `Unknown or invalid parameter ${k}`);
      if (p.level !== undefined && !LEVELS.includes(p.level as (typeof LEVELS)[number]))
        throw new ApiError(400, 'params.level must be a log level');
      if (p.direction !== undefined && p.direction !== 'above' && p.direction !== 'below')
        throw new ApiError(400, 'params.direction must be above or below');
      out.params = p;
    }
    if (b.channels !== undefined) {
      if (!Array.isArray(b.channels)) throw new ApiError(400, 'channels must be a list of channel ids');
      out.channels = b.channels.map((c) => uuid(c, 'channel id'));
    }
    if (b.enabled !== undefined) out.enabled = b.enabled === true;
    if (b.public !== undefined) out.public = b.public === true;
    if (b.runbook_url !== undefined) {
      if (b.runbook_url !== null && (typeof b.runbook_url !== 'string' || !/^https?:\/\/\S+$/.test(b.runbook_url)))
        throw new ApiError(400, 'runbook_url must be an http(s) URL');
      out.runbook_url = b.runbook_url;
    }
    return out;
  };

  app.get('/admin/v1/alerts/rules', async (req) => {
    await requireService(ctx, req);
    return (
      await db.query(
        `SELECT r.*, (SELECT row_to_json(i) FROM bauta.alert_incidents i WHERE i.rule_id = r.id AND i.resolved_at IS NULL LIMIT 1) AS incident
           FROM bauta.alert_rules r ORDER BY r.created_at`,
      )
    ).rows;
  });

  // An alert on audit log entries tells who did what: it needs audit:read too.
  const mayWatchAudit = (req: FastifyRequest, kind: unknown) => {
    if (kind === 'audit_actions' && req.adminActor && !req.adminActor.permissions.has('audit:read'))
      throw new ApiError(403, 'Alerts on the audit log also need the audit:read permission', 'insufficient_permission');
  };

  app.post('/admin/v1/alerts/rules', async (req) => {
    const admin = await requireService(ctx, req);
    const r = parseRule((req.body ?? {}) as Record<string, unknown>, false);
    mayWatchAudit(req, r.kind);
    const cols = Object.keys(r);
    const row = (
      await db.query(
        `INSERT INTO bauta.alert_rules (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
        Object.values(r),
      )
    ).rows[0];
    await audit(ctx, req, admin, 'alerts.rule.create', row.id, r);
    return row;
  });

  app.put('/admin/v1/alerts/rules/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const id = uuid((req.params as { id: string }).id);
    const r = parseRule((req.body ?? {}) as Record<string, unknown>, true);
    mayWatchAudit(req, r.kind);
    const keys = Object.keys(r);
    if (!keys.length) throw new ApiError(400, 'Nothing to update');
    const row = (
      await db.query(
        `UPDATE bauta.alert_rules SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`,
        [id, ...Object.values(r)],
      )
    ).rows[0];
    if (!row) throw new ApiError(404, 'Rule not found', 'not_found');
    await audit(ctx, req, admin, 'alerts.rule.update', id, r);
    return row;
  });

  app.delete('/admin/v1/alerts/rules/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const id = uuid((req.params as { id: string }).id);
    const r = await db.query(`DELETE FROM bauta.alert_rules WHERE id = $1`, [id]);
    if (!r.rowCount) throw new ApiError(404, 'Rule not found', 'not_found');
    await db.query(
      `UPDATE bauta.alert_incidents SET resolved_at = now() WHERE rule_id IS NULL AND resolved_at IS NULL`,
    );
    await audit(ctx, req, admin, 'alerts.rule.delete', id);
    return reply.code(204).send();
  });

  /** Evaluate every rule now (otherwise every minute). */
  app.post('/admin/v1/alerts/evaluate', async (req) => {
    await requireService(ctx, req);
    return deps.alerts.evaluateAll();
  });

  app.get('/admin/v1/alerts/incidents', async (req) => {
    await requireService(ctx, req);
    const open = (req.query as { open?: string }).open === 'true';
    return (
      await db.query(
        `SELECT * FROM bauta.alert_incidents ${open ? 'WHERE resolved_at IS NULL' : ''} ORDER BY started_at DESC LIMIT 200`,
      )
    ).rows;
  });

  app.get('/admin/v1/alerts/channels', async (req) => {
    await requireService(ctx, req);
    return (
      await db.query(
        `SELECT id, name, kind, created_at, last_sent_at, last_error FROM bauta.alert_channels ORDER BY created_at`,
      )
    ).rows;
  });

  app.post('/admin/v1/alerts/channels', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as { name?: unknown; kind?: unknown; target?: unknown };
    if (typeof b.name !== 'string' || !b.name.trim()) throw new ApiError(400, 'name is required');
    if (!CHANNEL_KINDS.includes(b.kind as (typeof CHANNEL_KINDS)[number]))
      throw new ApiError(400, `kind must be one of ${CHANNEL_KINDS.join(', ')}`);
    const target = deps.alerts.validateTarget(String(b.kind), b.target, deps.allowPrivate, production);
    // Webhooks are signed with a secret of their own, shown once.
    const secret = b.kind === 'webhook' ? randomBytes(24).toString('base64url') : undefined;
    const stored = secret ? JSON.stringify({ url: target, secret }) : target;
    const row = (
      await db.query(
        `INSERT INTO bauta.alert_channels (name, kind, target_sealed) VALUES ($1, $2, $3) RETURNING id, name, kind, created_at`,
        [b.name.trim().slice(0, 100), b.kind, deps.alerts.seal(stored)],
      )
    ).rows[0];
    await audit(ctx, req, admin, 'alerts.channel.create', row.id, { kind: b.kind });
    return { ...row, ...(secret ? { signing_secret: secret } : {}) };
  });

  app.delete('/admin/v1/alerts/channels/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const id = uuid((req.params as { id: string }).id);
    const r = await db.query(`DELETE FROM bauta.alert_channels WHERE id = $1`, [id]);
    if (!r.rowCount) throw new ApiError(404, 'Channel not found', 'not_found');
    await db.query(`UPDATE bauta.alert_rules SET channels = array_remove(channels, $1::uuid)`, [id]);
    await audit(ctx, req, admin, 'alerts.channel.delete', id);
    return reply.code(204).send();
  });

  app.post('/admin/v1/alerts/channels/:id/test', async (req) => {
    await requireService(ctx, req);
    const id = uuid((req.params as { id: string }).id);
    const c = (await db.query(`SELECT * FROM bauta.alert_channels WHERE id = $1`, [id])).rows[0];
    if (!c) throw new ApiError(404, 'Channel not found', 'not_found');
    try {
      await deps.alerts.send(
        c.kind,
        deps.alerts.openTarget(c.target_sealed),
        { id: 'test', name: 'Test alert', severity: 'info' } as Pick<AlertRule, 'id' | 'name' | 'severity'>,
        {
          id: '0',
          message: 'This is a test message from BautaBase: the channel works.',
          started_at: new Date(),
          resolved_at: null,
        },
        'test',
      );
      await db.query(`UPDATE bauta.alert_channels SET last_sent_at = now(), last_error = NULL WHERE id = $1`, [id]);
      return { sent: true };
    } catch (e) {
      await db.query(`UPDATE bauta.alert_channels SET last_error = $2 WHERE id = $1`, [
        id,
        (e as Error).message.slice(0, 300),
      ]);
      throw new ApiError(502, `The channel did not accept the test: ${(e as Error).message}`, 'channel_failed');
    }
  });

  // ------------------------------------------------------------------ log drains

  app.get('/admin/v1/log-drains', async (req) => {
    await requireService(ctx, req);
    return (
      await db.query(
        `SELECT d.id, d.name, d.kind, d.source, d.actions, d.config, d.services, d.min_level, d.enabled, d.shipped,
                d.last_shipped_at, d.last_error, d.created_at,
                CASE WHEN d.source = 'audit' THEN (SELECT count(*) FROM bauta.audit_log a WHERE a.id > d.cursor)
                     ELSE (SELECT count(*) FROM bauta.logs l WHERE l.id > d.cursor) END::int AS behind
           FROM bauta.log_drains d ORDER BY d.created_at`,
      )
    ).rows;
  });

  const drainFields = (b: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    if (b.services !== undefined) {
      if (
        b.services !== null &&
        (!Array.isArray(b.services) || b.services.some((s) => !LOG_SERVICES.includes(String(s))))
      )
        throw new ApiError(400, `services must be null or a list of ${LOG_SERVICES.join(', ')}`);
      out.services = b.services;
    }
    if (b.min_level !== undefined) {
      if (!LEVELS.includes(b.min_level as (typeof LEVELS)[number]))
        throw new ApiError(400, `min_level must be one of ${LEVELS.join(', ')}`);
      out.min_level = b.min_level;
    }
    if (b.enabled !== undefined) out.enabled = b.enabled === true;
    if (b.actions !== undefined) {
      if (
        b.actions !== null &&
        (!Array.isArray(b.actions) ||
          b.actions.length > 50 ||
          b.actions.some((a) => !/^[a-z0-9_.]{1,80}$/.test(String(a))))
      )
        throw new ApiError(400, 'actions must be null or a list of action prefixes such as member. or settings.update');
      out.actions = Array.isArray(b.actions) && b.actions.length ? b.actions.map(String) : null;
    }
    return out;
  };
  /** The audit log leaves the server through an audit drain: that needs audit:read too. */
  const mayShipAudit = (req: FastifyRequest) => {
    const actor = req.adminActor;
    if (actor && !actor.permissions.has('audit:read'))
      throw new ApiError(403, 'Shipping the audit log also needs the audit:read permission', 'insufficient_permission');
  };

  app.post('/admin/v1/log-drains', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b.name !== 'string' || !b.name.trim()) throw new ApiError(400, 'name is required');
    if (!DRAIN_KINDS.includes(b.kind as (typeof DRAIN_KINDS)[number]))
      throw new ApiError(400, `kind must be one of ${DRAIN_KINDS.join(', ')}`);
    const config = deps.drains.validate(String(b.kind), (b.config ?? {}) as Record<string, unknown>);
    if ((b.kind === 'datadog' || b.kind === 's3') && !b.secret)
      throw new ApiError(400, `secret is required for ${b.kind}`);
    const extra = drainFields(b);
    const source = b.source === undefined ? 'logs' : String(b.source);
    if (!(DRAIN_SOURCES as readonly string[]).includes(source))
      throw new ApiError(400, `source must be one of ${DRAIN_SOURCES.join(', ')}`);
    if (source === 'audit') mayShipAudit(req);
    // A new drain starts from now: the log, or the audit log, it ships.
    const row = (
      await db.query(
        `INSERT INTO bauta.log_drains (name, kind, config, secret_sealed, services, min_level, enabled, source, actions, cursor)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
                 CASE WHEN $8 = 'audit' THEN (SELECT coalesce(max(id), 0) FROM bauta.audit_log)
                      ELSE (SELECT coalesce(max(id), 0) FROM bauta.logs) END)
         RETURNING id, name, kind, source, actions, config, services, min_level, enabled, created_at`,
        [
          b.name.trim().slice(0, 100),
          b.kind,
          config,
          typeof b.secret === 'string' && b.secret ? deps.drains.seal(b.secret) : null,
          extra.services ?? null,
          extra.min_level ?? 'info',
          extra.enabled ?? true,
          source,
          extra.actions ?? null,
        ],
      )
    ).rows[0];
    await audit(ctx, req, admin, 'log_drain.create', row.id, { kind: b.kind, source, config });
    return row;
  });

  app.put('/admin/v1/log-drains/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const id = uuid((req.params as { id: string }).id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const sets = drainFields(b);
    const current = (await db.query(`SELECT source FROM bauta.log_drains WHERE id = $1`, [id])).rows[0];
    if (current?.source === 'audit') mayShipAudit(req);
    if (typeof b.name === 'string' && b.name.trim()) sets.name = b.name.trim().slice(0, 100);
    if (typeof b.secret === 'string' && b.secret) sets.secret_sealed = deps.drains.seal(b.secret);
    if (b.config !== undefined) {
      const kind = (await db.query(`SELECT kind FROM bauta.log_drains WHERE id = $1`, [id])).rows[0]?.kind;
      if (!kind) throw new ApiError(404, 'Drain not found', 'not_found');
      sets.config = deps.drains.validate(kind, b.config as Record<string, unknown>);
    }
    const keys = Object.keys(sets);
    if (!keys.length) throw new ApiError(400, 'Nothing to update');
    const row = (
      await db.query(
        `UPDATE bauta.log_drains SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1
         RETURNING id, name, kind, source, actions, config, services, min_level, enabled`,
        [id, ...Object.values(sets)],
      )
    ).rows[0];
    if (!row) throw new ApiError(404, 'Drain not found', 'not_found');
    await audit(ctx, req, admin, 'log_drain.update', id, {
      ...sets,
      secret_sealed: sets.secret_sealed ? '[changed]' : undefined,
    });
    return row;
  });

  app.delete('/admin/v1/log-drains/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const id = uuid((req.params as { id: string }).id);
    const r = await db.query(`DELETE FROM bauta.log_drains WHERE id = $1`, [id]);
    if (!r.rowCount) throw new ApiError(404, 'Drain not found', 'not_found');
    await audit(ctx, req, admin, 'log_drain.delete', id);
    return reply.code(204).send();
  });

  app.post('/admin/v1/log-drains/:id/test', async (req) => {
    await requireService(ctx, req);
    const id = uuid((req.params as { id: string }).id);
    const d = (await db.query(`SELECT * FROM bauta.log_drains WHERE id = $1`, [id])).rows[0];
    if (!d) throw new ApiError(404, 'Drain not found', 'not_found');
    try {
      await deps.drains.send(d, [
        {
          id: 0,
          at: new Date().toISOString(),
          service: 'system',
          level: 'info',
          event: 'drain.test',
          message: `Test entry from BautaBase for the drain "${d.name}"`,
          data: {},
        },
      ]);
      return { sent: true };
    } catch (e) {
      throw new ApiError(502, `The destination did not accept the test: ${(e as Error).message}`, 'drain_failed');
    }
  });

  // ------------------------------------------------------------------ public status page

  if (cfg.observability.statusPage) {
    app.get('/status.json', async (_req, reply) =>
      reply.header('Cache-Control', 'public, max-age=30').send(await statusPage(db, deps.ready)),
    );
    app.get('/status', async (_req, reply) => {
      const s = await statusPage(db, deps.ready);
      return reply
        .type('text/html; charset=utf-8')
        .header('Cache-Control', 'public, max-age=30')
        .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'")
        .send(statusHtml(s));
    });
  }
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function statusHtml(s: Awaited<ReturnType<typeof statusPage>>) {
  const label = { operational: 'Operational', degraded: 'Degraded performance', outage: 'Outage' } as const;
  const headline = {
    operational: 'All systems operational',
    degraded: 'Some systems are degraded',
    outage: 'There is an outage',
  }[s.status as 'operational'];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Status</title><style>
:root{--bg:#f7f8fa;--panel:#fff;--text:#1a1d23;--muted:#5f6673;--border:#e1e4ea;--ok:#15803d;--warn:#b45309;--bad:#b91c1c}
@media (prefers-color-scheme:dark){:root{--bg:#0e1013;--panel:#16191d;--text:#e7e9ec;--muted:#9aa1ad;--border:#2a2f36;--ok:#4ade80;--warn:#fbbf24;--bad:#f87171}}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,sans-serif}main{max-width:720px;margin:0 auto;padding:32px 16px}
h1{font-size:24px;margin:0 0 4px}.muted{color:var(--muted);font-size:14px}.card{background:var(--panel);border:1px solid var(--border);border-radius:8px;margin:16px 0}
.row{display:flex;justify-content:space-between;gap:12px;padding:12px 16px;border-top:1px solid var(--border)}.row:first-child{border-top:0}
.operational{color:var(--ok)}.degraded{color:var(--warn)}.outage{color:var(--bad)}.dot::before{content:"● "}
</style></head><body><main><h1 class="${s.status}">${headline}</h1><p class="muted">Updated ${esc(new Date(s.updated_at).toUTCString())}</p>
<div class="card">${s.components.map((c) => `<div class="row"><span>${esc(c.name)}</span><span class="dot ${c.status}">${label[c.status as 'operational']}</span></div>`).join('')}</div>
${s.incidents.length ? `<h2>Incidents</h2><div class="card">${s.incidents.map((i) => `<div class="row"><span>${esc(String(i.title))}</span><span class="${i.resolved_at ? 'operational' : 'degraded'}">${i.resolved_at ? `Resolved ${esc(new Date(i.resolved_at).toUTCString())}` : `Ongoing since ${esc(new Date(i.started_at).toUTCString())}`}</span></div>`).join('')}</div>` : ''}
</main></body></html>`;
}
