import { createHmac } from 'node:crypto';
import { SecretBox } from '../auth/mfa.js';
import type { Mailer } from '../auth/mailer.js';
import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { validateWebhookUrl } from '../webhooks/index.js';
import { percentile } from './telemetry.js';

/**
 * Alerting (design 07): rules evaluated every minute by one server; an incident opens when a rule
 * crosses its threshold and resolves when it comes back; both are sent to the rule's channels
 * (e-mail, signed webhook, Slack, Discord, Microsoft Teams, PagerDuty) and recorded in the log.
 */

export const RULE_KINDS: Record<
  string,
  { label: string; unit: string; direction: 'above' | 'below'; params?: string[] }
> = {
  error_rate: { label: 'Server error rate', unit: '%', direction: 'above', params: ['service', 'min_requests'] },
  latency_p95: { label: 'p95 latency', unit: 'ms', direction: 'above', params: ['service'] },
  failed_logins: { label: 'Failed sign-ins', unit: 'count', direction: 'above' },
  security_events: {
    label: 'Security events (severity ≥ min_severity)',
    unit: 'count',
    direction: 'above',
    params: ['min_severity'],
  },
  function_errors: { label: 'Function errors', unit: 'count', direction: 'above', params: ['function'] },
  webhook_dead: { label: 'Webhook deliveries given up', unit: 'count', direction: 'above' },
  webhook_backlog: { label: 'Webhook deliveries waiting', unit: 'count', direction: 'above' },
  disk_free_percent: { label: 'Free disk space', unit: '%', direction: 'below' },
  db_connections_percent: { label: 'Database connections used', unit: '%', direction: 'above' },
  db_lock_waits: { label: 'Queries waiting for locks', unit: 'count', direction: 'above' },
  db_longest_query_seconds: { label: 'Longest running query', unit: 's', direction: 'above' },
  db_xid_wraparound_percent: {
    label: 'Transaction ID age, as a share of the wraparound limit',
    unit: '%',
    direction: 'above',
  },
  db_dead_rows_percent: { label: 'Dead rows awaiting vacuum', unit: '%', direction: 'above' },
  db_temp_bytes_per_min: { label: 'Temporary files written per minute', unit: 'bytes', direction: 'above' },
  event_loop_delay: { label: 'Event loop delay (p99)', unit: 'ms', direction: 'above' },
  backup_age_hours: { label: 'Hours since the last successful backup', unit: 'h', direction: 'above' },
  pitr_streaming: {
    label: 'Point-in-time recovery WAL stream down (1 while PITR is on and the stream is not running)',
    unit: 'count',
    direction: 'above',
  },
  wal_slot_retained_bytes: {
    label: 'WAL kept on the database server for the PITR replication slot',
    unit: 'bytes',
    direction: 'above',
  },
  replica_lag_bytes: { label: 'Largest replay lag of a streaming replica', unit: 'bytes', direction: 'above' },
  drill_age_days: { label: 'Days since a recovery drill last proved recovery exact', unit: 'd', direction: 'above' },
  servers_down: { label: 'Servers that stopped reporting', unit: 'count', direction: 'above' },
  db_size_bytes: { label: 'Database size', unit: 'bytes', direction: 'above' },
  storage_bytes: { label: 'Stored files', unit: 'bytes', direction: 'above' },
  monthly_active_users: { label: 'Monthly active users', unit: 'count', direction: 'above' },
  egress_bytes_month: { label: 'Data transferred out this month', unit: 'bytes', direction: 'above' },
  realtime_connections_percent: { label: 'Realtime connections used (of the limit)', unit: '%', direction: 'above' },
  realtime_authz_p95: { label: 'Realtime channel authorization time (p95)', unit: 'ms', direction: 'above' },
  realtime_authz_denied: {
    label: 'Realtime joins refused by policies (per minute)',
    unit: 'count',
    direction: 'above',
  },
  database_unavailable: {
    label: 'Database not usable (1 when unreachable, read-only or near transaction ID wraparound)',
    unit: 'count',
    direction: 'above',
  },
  leaked_secret_keys: {
    label: 'Secret API keys marked leaked and not revoked',
    unit: 'count',
    direction: 'above',
  },
  cron_failures: { label: 'Failed cron runs (SQL jobs and scheduled functions)', unit: 'count', direction: 'above' },
  audit_actions: {
    label: 'Audit log entries matching (action, actor, target)',
    unit: 'count',
    direction: 'above',
    params: ['action', 'actor', 'target'],
  },
  queue_backlog: {
    label: 'Messages waiting in a queue (the deepest, or the one named)',
    unit: 'count',
    direction: 'above',
    params: ['queue'],
  },
  queue_oldest_age_seconds: {
    label: 'Age of the oldest message waiting in a queue',
    unit: 's',
    direction: 'above',
    params: ['queue'],
  },
  workflow_failure_rate: {
    label: 'Workflow runs that failed (% of finished runs; min_runs, 5 by default)',
    unit: '%',
    direction: 'above',
    params: ['workflow', 'min_runs'],
  },
  cdn_purges_failing: {
    label: 'CDN purges that failed and are waiting to be retried',
    unit: 'count',
    direction: 'above',
  },
  error_groups_new: {
    label: 'New or regressed error groups (source: server or function)',
    unit: 'count',
    direction: 'above',
    params: ['source'],
  },
  slo_burn_rate: {
    label: 'SLO error budget burn rate (the lower of the window and a twelfth of it)',
    unit: 'x',
    direction: 'above',
    params: ['slo'],
  },
  log_count: {
    label: 'Log entries matching (service, level, event)',
    unit: 'count',
    direction: 'above',
    params: ['service', 'level', 'event'],
  },
};

export const CHANNEL_KINDS = ['email', 'webhook', 'slack', 'discord', 'teams', 'pagerduty'] as const;

export interface AlertRule {
  id: string;
  name: string;
  kind: string;
  params: Record<string, string | number>;
  threshold: number;
  window_min: number;
  severity: 'info' | 'warning' | 'critical';
  channels: string[];
  enabled: boolean;
  public: boolean;
  runbook_url?: string | null;
}

export interface Incident {
  id: string;
  rule_id: string;
  rule_name: string;
  severity: string;
  started_at: Date;
  resolved_at: Date | null;
  message: string;
  last_value: number | null;
  notified_at?: Date | null;
  /** Opened while a silence covered its rule: nobody was told (M3.3). */
  silenced?: boolean;
}

const LOCK = 0x414c5254; // "ALRT"

export class AlertEngine {
  private timer?: NodeJS.Timeout;
  private box: SecretBox;

  constructor(
    private db: Database,
    secret: string,
    private deps: {
      mailer: Mailer;
      fetch: typeof fetch;
      log: (e: {
        level: 'info' | 'warn' | 'error';
        event: string;
        message: string;
        data: Record<string, unknown>;
      }) => void;
      lastBackupAt: () => number | null;
      /** Point-in-time recovery figures (M2.2); absent when PITR isn't wired in. */
      pitr?: () => { enabled: boolean; streaming: boolean; retainedBytes: number; lastPassedDrillAt: number };
      /** SLO burn rates (M3.1). */
      sloBurnRate?: (slo: string, windowMin: number) => Promise<number>;
      /** New or regressed error groups (M3.2). */
      newErrorGroups?: (minutes: number, source?: string) => Promise<number>;
      pagerDutyUrl: string;
      siteUrl: string;
    },
  ) {
    this.box = new SecretBox(secret, 'alert-channel-encryption');
  }

  start() {
    this.timer = setInterval(() => void this.evaluateAll().catch(() => {}), 60_000);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
  }

  seal(target: string) {
    return this.box.seal(Buffer.from(target));
  }

  /** A channel's stored target (for sending a test). */
  openTarget(sealed: string) {
    return this.box.open(sealed).toString();
  }

  /** Validate a channel's target for its kind. */
  validateTarget(kind: string, target: unknown, allowPrivate: boolean, production: boolean): string {
    if (typeof target !== 'string' || !target.trim()) throw new ApiError(400, 'target is required');
    const t = target.trim();
    if (kind === 'email') {
      const list = t.split(',').map((x) => x.trim());
      if (!list.length || list.length > 20 || list.some((x) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x)))
        throw new ApiError(400, 'target: up to 20 e-mail addresses, comma-separated');
      return list.join(',');
    }
    if (kind === 'pagerduty') {
      if (!/^[A-Za-z0-9]{20,64}$/.test(t)) throw new ApiError(400, 'target: a PagerDuty integration (routing) key');
      return t;
    }
    return validateWebhookUrl(t, allowPrivate, production);
  }

  // ------------------------------------------------------------------ evaluation

  /** The rule's current value. */
  async measure(rule: AlertRule): Promise<number | null> {
    const w = Math.max(1, rule.window_min);
    const p = rule.params ?? {};
    const one = async (sql: string, vals: unknown[] = []) => {
      const v = (await this.db.query(sql, vals)).rows[0]?.v;
      return v === null || v === undefined ? null : Number(v);
    };
    const latestMetric = (name: string, agg: 'min' | 'max' = 'max') =>
      one(
        `SELECT ${agg}(value) AS v FROM (SELECT DISTINCT ON (node, labels) value FROM bauta.metric_points
           WHERE name = $1 AND at > now() - make_interval(mins => $2) ORDER BY node, labels, at DESC) x`,
        [name, Math.max(w, 3)],
      );
    switch (rule.kind) {
      case 'error_rate': {
        const r = (
          await this.db.query(
            `SELECT coalesce(sum(count), 0) AS total, coalesce(sum(count) FILTER (WHERE status_class = 5), 0) AS errors
               FROM bauta.request_stats WHERE minute > now() - make_interval(mins => $1) AND ($2::text IS NULL OR service = $2)`,
            [w, p.service ?? null],
          )
        ).rows[0];
        const total = Number(r.total);
        if (total < Number(p.min_requests ?? 20)) return 0;
        return Math.round((Number(r.errors) / total) * 10000) / 100;
      }
      case 'latency_p95': {
        const rows = (
          await this.db.query<{ buckets: string[] }>(
            `SELECT buckets FROM bauta.request_stats WHERE minute > now() - make_interval(mins => $1)
               AND ($2::text IS NULL OR service = $2)`,
            [w, p.service ?? null],
          )
        ).rows;
        const sum: number[] = [];
        for (const r of rows) r.buckets.forEach((v, i) => (sum[i] = (sum[i] ?? 0) + Number(v)));
        return percentile(sum, 0.95) ?? 0;
      }
      case 'failed_logins':
        return one(
          `SELECT coalesce(sum(count), 0) AS v FROM bauta.request_stats WHERE minute > now() - make_interval(mins => $1)
             AND service = 'auth' AND starts_with(route, '/auth/v1/token?grant_type=') AND route <> '/auth/v1/token?grant_type=refresh_token'
             AND status_class = 4`,
          [w],
        );
      case 'security_events':
        return one(
          `SELECT count(*) AS v FROM sentinel.events WHERE at > now() - make_interval(mins => $1) AND severity >= $2`,
          [w, Number(p.min_severity ?? 4)],
        );
      case 'function_errors':
        return one(
          `SELECT count(*) AS v FROM bauta.function_logs WHERE at > now() - make_interval(mins => $1)
             AND (status >= 500 OR error IS NOT NULL) AND ($2::text IS NULL OR function = $2)`,
          [w, p.function ?? null],
        );
      case 'webhook_dead':
        return one(
          `SELECT count(*) AS v FROM bauta.webhook_deliveries WHERE status = 'dead' AND next_attempt_at > now() - make_interval(mins => $1)`,
          [w],
        );
      case 'leaked_secret_keys':
        return one(
          `SELECT count(*) AS v FROM bauta.api_keys WHERE kind = 'secret' AND leaked_at IS NOT NULL AND revoked_at IS NULL`,
        );
      case 'webhook_backlog':
        return one(`SELECT count(*) AS v FROM bauta.webhook_deliveries WHERE status = 'pending'`);
      case 'disk_free_percent':
        return latestMetric('disk_free_percent', 'min');
      case 'db_connections_percent':
      case 'db_lock_waits':
      case 'db_longest_query_seconds':
      case 'db_xid_wraparound_percent':
      case 'db_dead_rows_percent':
      case 'db_temp_bytes_per_min':
      case 'db_size_bytes':
      case 'storage_bytes':
        return latestMetric(rule.kind);
      case 'event_loop_delay':
        return latestMetric('event_loop_delay_p99_ms');
      case 'backup_age_hours': {
        const last = this.deps.lastBackupAt();
        return last === null ? 1e6 : Math.round(((Date.now() - last) / 3_600_000) * 10) / 10;
      }
      case 'pitr_streaming': {
        const s = this.deps.pitr?.();
        return s?.enabled ? (s.streaming ? 0 : 1) : 0;
      }
      case 'wal_slot_retained_bytes': {
        const s = this.deps.pitr?.();
        return s?.enabled && s.retainedBytes >= 0 ? s.retainedBytes : 0;
      }
      case 'replica_lag_bytes':
        // On the primary: how far behind the furthest streaming replica has replayed (0 without replicas).
        return one(
          `SELECT coalesce(max(pg_wal_lsn_diff(pg_current_wal_lsn(), coalesce(replay_lsn, flush_lsn, write_lsn, sent_lsn))), 0) AS v
             FROM pg_stat_replication WHERE application_name <> 'bauta-pitr' AND state = 'streaming'`,
        );
      case 'drill_age_days': {
        const s = this.deps.pitr?.();
        if (!s?.enabled) return 0;
        return s.lastPassedDrillAt ? Math.round(((Date.now() - s.lastPassedDrillAt) / 86_400_000) * 10) / 10 : 1e6;
      }
      case 'servers_down':
        return one(
          `SELECT count(*) AS v FROM sentinel.nodes WHERE last_seen < now() - interval '2 minutes' AND last_seen > now() - interval '1 hour'`,
        );
      case 'monthly_active_users':
        return one(`SELECT count(*) AS v FROM auth.users WHERE last_sign_in_at > now() - interval '30 days'`);
      case 'egress_bytes_month':
        return one(
          `SELECT coalesce(sum(bytes_out), 0) AS v FROM bauta.request_stats WHERE minute >= date_trunc('month', now())`,
        );
      case 'realtime_connections_percent':
        return latestMetric('realtime_connections_percent');
      case 'realtime_authz_p95':
        return latestMetric('realtime_authz_p95_ms');
      case 'realtime_authz_denied':
        return latestMetric('realtime_authz_denied_per_min');
      case 'database_unavailable': {
        try {
          const r = (
            await this.db.query(
              `SELECT pg_is_in_recovery() AS recovery, current_setting('default_transaction_read_only') = 'on' AS ro,
                      (SELECT max(age(datfrozenxid)) FROM pg_database) AS xid_age`,
            )
          ).rows[0];
          return r.recovery || r.ro || Number(r.xid_age) > 1_600_000_000 ? 1 : 0;
        } catch {
          return 1;
        }
      }
      case 'cron_failures':
        return one(
          `SELECT (SELECT count(*) FROM bauta.cron_runs WHERE status = 'failed' AND started_at > now() - make_interval(mins => $1))
                + (SELECT count(*) FROM bauta.function_schedule_runs WHERE (status >= 400 OR error IS NOT NULL)
                     AND started_at > now() - make_interval(mins => $1)) AS v`,
          [w],
        );
      case 'audit_actions':
        // e.g. action role.grant (threshold 0: any), api_key.rotate, or user.delete above N in M minutes.
        return one(
          `SELECT count(*) AS v FROM bauta.audit_log WHERE at > now() - make_interval(mins => $1)
             AND ($2::text IS NULL OR (CASE WHEN right($2, 1) = '*' THEN starts_with(action, rtrim($2, '*')) ELSE action = $2 END))
             AND ($3::text IS NULL OR actor = $3) AND ($4::text IS NULL OR target = $4)`,
          [w, p.action ? String(p.action) : null, p.actor ? String(p.actor) : null, p.target ? String(p.target) : null],
        );
      case 'queue_backlog':
      case 'queue_oldest_age_seconds': {
        // The latest sample of each queue in the window (sampled every minute on one server).
        const col = rule.kind === 'queue_backlog' ? 'depth' : 'coalesce(oldest_age_secs, 0)';
        return one(
          `SELECT coalesce(max(v), 0) AS v FROM (SELECT DISTINCT ON (queue_name) ${col} AS v FROM bauta.queue_samples
             WHERE at > now() - make_interval(mins => $1) AND ($2::text IS NULL OR queue_name = $2)
             ORDER BY queue_name, at DESC) x`,
          [Math.max(w, 2), p.queue ? String(p.queue) : null],
        );
      }
      case 'workflow_failure_rate': {
        const r = (
          await this.db.query(
            `SELECT count(*) FILTER (WHERE r.status IN ('succeeded', 'failed')) AS finished,
                    count(*) FILTER (WHERE r.status = 'failed') AS failed
               FROM bauta.workflow_runs r JOIN bauta.workflows w ON w.id = r.workflow_id
              WHERE r.finished_at > now() - make_interval(mins => $1) AND ($2::text IS NULL OR w.name = $2)`,
            [w, p.workflow ? String(p.workflow) : null],
          )
        ).rows[0];
        const finished = Number(r.finished);
        if (finished < Number(p.min_runs ?? 5)) return 0;
        return Math.round((Number(r.failed) / finished) * 10000) / 100;
      }
      case 'cdn_purges_failing':
        return one(`SELECT count(*) AS v FROM storage.cdn_purges WHERE attempts > 0`, []);
      case 'error_groups_new':
        return this.deps.newErrorGroups ? this.deps.newErrorGroups(w, p.source ? String(p.source) : undefined) : null;
      case 'slo_burn_rate': {
        if (!this.deps.sloBurnRate || !p.slo) return null;
        return this.deps.sloBurnRate(String(p.slo), w);
      }
      case 'log_count': {
        const levels = ['debug', 'info', 'warn', 'error'];
        const lvl = p.level ? levels.slice(levels.indexOf(String(p.level))) : null;
        return one(
          `SELECT count(*) AS v FROM bauta.logs WHERE at > now() - make_interval(mins => $1)
             AND ($2::text IS NULL OR service = $2) AND ($3::text[] IS NULL OR level = ANY($3))
             AND ($4::text IS NULL OR (CASE WHEN right($4, 1) = '*' THEN starts_with(event, rtrim($4, '*')) ELSE event = $4 END))`,
          [w, p.service ?? null, lvl, p.event ?? null],
        );
      }
      default:
        return null;
    }
  }

  firing(rule: AlertRule, value: number | null) {
    if (value === null) return false;
    const dir =
      (rule.params?.direction as 'above' | 'below' | undefined) ?? RULE_KINDS[rule.kind]?.direction ?? 'above';
    return dir === 'below' ? value < rule.threshold : value > rule.threshold;
  }

  /** Evaluate every enabled rule (one server at a time). Returns what changed. */
  async evaluateAll(): Promise<{ ran: boolean; opened: string[]; resolved: string[] }> {
    const opened: string[] = [];
    const resolved: string[] = [];
    const lock = await this.db.pool.connect();
    try {
      if (!(await lock.query(`SELECT pg_try_advisory_lock($1) AS ok`, [LOCK])).rows[0].ok)
        return { ran: false, opened, resolved };
      try {
        const rules = (await this.db.query<AlertRule>(`SELECT * FROM bauta.alert_rules WHERE enabled`)).rows;
        for (const rule of rules) {
          let value: number | null;
          try {
            value = await this.measure(rule);
          } catch (e) {
            this.deps.log({
              level: 'warn',
              event: 'alert.error',
              message: `${rule.name}: ${(e as Error).message}`,
              data: { rule: rule.id },
            });
            continue;
          }
          await this.db.query(`UPDATE bauta.alert_rules SET last_value = $2, last_checked_at = now() WHERE id = $1`, [
            rule.id,
            value,
          ]);
          const open = (
            await this.db.query<Incident>(
              `SELECT * FROM bauta.alert_incidents WHERE rule_id = $1 AND resolved_at IS NULL`,
              [rule.id],
            )
          ).rows[0];
          const fire = this.firing(rule, value);
          const silence = fire ? await this.silenceFor(rule) : null;
          if (fire && !open) {
            const message = `${rule.name}: ${RULE_KINDS[rule.kind]?.label ?? rule.kind} is ${format(value!, rule.kind)} (threshold ${format(rule.threshold, rule.kind)})`;
            const inc = (
              await this.db.query<Incident>(
                `INSERT INTO bauta.alert_incidents (rule_id, rule_name, severity, peak_value, last_value, message, runbook_url, silenced)
                 VALUES ($1, $2, $3, $4, $4, $5, $6, $7) RETURNING *`,
                [rule.id, rule.name, rule.severity, value, message, rule.runbook_url ?? null, silence !== null],
              )
            ).rows[0];
            opened.push(inc.id);
            this.deps.log({
              level: rule.severity === 'critical' ? 'error' : 'warn',
              event: silence ? 'alert.silenced' : 'alert.firing',
              message: silence ? `${message} (silenced: ${silence.reason || 'no reason given'})` : message,
              data: { rule: rule.id, incident: Number(inc.id), value, ...(silence ? { silence: silence.id } : {}) },
            });
            if (!silence) await this.notify(rule, inc, 'firing');
          } else if (open && fire) {
            await this.db.query(
              `UPDATE bauta.alert_incidents SET last_value = $2,
                      peak_value = CASE WHEN $3 = 'below' THEN least(peak_value, $2) ELSE greatest(peak_value, $2) END WHERE id = $1`,
              [open.id, value, RULE_KINDS[rule.kind]?.direction ?? 'above'],
            );
            // The silence ended while it still fires: tell the channels now.
            if (open.silenced && !silence) {
              await this.db.query(`UPDATE bauta.alert_incidents SET silenced = false WHERE id = $1`, [open.id]);
              this.deps.log({
                level: rule.severity === 'critical' ? 'error' : 'warn',
                event: 'alert.firing',
                message: `${open.message} (silence ended)`,
                data: { rule: rule.id, incident: Number(open.id), value },
              });
              await this.notify(rule, open, 'firing');
            }
          } else if (open && !fire) {
            const inc = (
              await this.db.query<Incident>(
                `UPDATE bauta.alert_incidents SET resolved_at = now(), last_value = $2 WHERE id = $1 RETURNING *`,
                [open.id, value],
              )
            ).rows[0];
            resolved.push(inc.id);
            this.deps.log({
              level: 'info',
              event: 'alert.resolved',
              message: `${rule.name}: resolved`,
              data: { rule: rule.id, incident: Number(inc.id), value },
            });
            // Channels never told it fired (it was silenced throughout) are not told it resolved.
            if (!open.silenced) await this.notify(rule, inc, 'resolved');
          }
        }
        // Incidents of deleted or disabled rules resolve.
        await this.db.query(
          `UPDATE bauta.alert_incidents i SET resolved_at = now() WHERE resolved_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM bauta.alert_rules r WHERE r.id = i.rule_id AND r.enabled)`,
        );
      } finally {
        await lock.query(`SELECT pg_advisory_unlock($1)`, [LOCK]).catch(() => {});
      }
    } finally {
      lock.release();
    }
    return { ran: true, opened, resolved };
  }

  // ------------------------------------------------------------------ delivery

  /** The active silence covering a rule, if any (M3.3). */
  async silenceFor(rule: Pick<AlertRule, 'id' | 'severity'>): Promise<{ id: string; reason: string } | null> {
    return (
      (
        await this.db.query<{ id: string; reason: string }>(
          `SELECT id, reason FROM bauta.alert_silences
            WHERE starts_at <= now() AND ends_at > now()
              AND (rule_id IS NULL OR rule_id = $1) AND (severity IS NULL OR severity = $2)
            ORDER BY ends_at DESC LIMIT 1`,
          [rule.id, rule.severity],
        )
      ).rows[0] ?? null
    );
  }

  private async notify(rule: AlertRule, inc: Incident, state: 'firing' | 'resolved') {
    if (!rule.channels.length) return;
    const channels = (
      await this.db.query<{ id: string; name: string; kind: string; target_sealed: string }>(
        `SELECT id, name, kind, target_sealed FROM bauta.alert_channels WHERE id = ANY($1)`,
        [rule.channels],
      )
    ).rows;
    const errors: string[] = [];
    for (const c of channels) {
      try {
        await this.send(c.kind, this.box.open(c.target_sealed).toString(), rule, inc, state);
        await this.db.query(`UPDATE bauta.alert_channels SET last_sent_at = now(), last_error = NULL WHERE id = $1`, [
          c.id,
        ]);
      } catch (e) {
        const msg = (e as Error).message.slice(0, 300);
        errors.push(`${c.name}: ${msg}`);
        await this.db.query(`UPDATE bauta.alert_channels SET last_error = $2 WHERE id = $1`, [c.id, msg]);
      }
    }
    await this.db.query(
      `UPDATE bauta.alert_incidents SET notified_at = now(), notify_errors = notify_errors || $2::jsonb WHERE id = $1`,
      [inc.id, JSON.stringify(errors)],
    );
  }

  /** Send one message (also used by "send a test"). */
  async send(
    kind: string,
    target: string,
    rule: Pick<AlertRule, 'name' | 'severity' | 'id'>,
    inc: Pick<Incident, 'id' | 'message' | 'started_at' | 'resolved_at'>,
    state: 'firing' | 'resolved' | 'test',
  ) {
    const title =
      state === 'test'
        ? `[BautaBase] Test alert: ${rule.name}`
        : state === 'resolved'
          ? `[BautaBase] Resolved: ${rule.name}`
          : `[BautaBase] ${rule.severity === 'critical' ? 'CRITICAL' : 'Alert'}: ${rule.name}`;
    const text = state === 'resolved' ? `${inc.message}\nResolved at ${new Date().toISOString()}.` : inc.message;
    const link = `${this.deps.siteUrl.replace(/\/+$/, '')}/studio/#/observability/~alerts`;
    const post = async (url: string, body: unknown, headers: Record<string, string> = {}) => {
      const res = await this.deps.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await res.body?.cancel();
    };
    switch (kind) {
      case 'email':
        for (const to of target.split(','))
          await this.deps.mailer.send({
            to,
            subject: title,
            text: `${text}\n\n${link}`,
            html: `<p>${esc(text).replace(/\n/g, '<br>')}</p><p><a href="${esc(link)}">Open Studio</a></p>`,
          });
        return;
      case 'slack':
        return post(target, { text: `*${title}*\n${text}\n<${link}|Open Studio>` });
      case 'discord':
        return post(target, { content: `**${title}**\n${text}\n${link}` });
      case 'teams':
        return post(target, { text: `**${title}**\n\n${text}\n\n[Open Studio](${link})` });
      case 'pagerduty':
        return post(this.deps.pagerDutyUrl, {
          routing_key: target,
          event_action: state === 'resolved' ? 'resolve' : 'trigger',
          dedup_key: `bauta-${rule.id}-${inc.id}`,
          payload: {
            summary: text.slice(0, 1000),
            severity: rule.severity === 'critical' ? 'critical' : rule.severity === 'info' ? 'info' : 'warning',
            source: 'bauta',
          },
          links: [{ href: link, text: 'Studio' }],
        });
      case 'webhook': {
        // Webhook targets are stored as {url, secret}; the secret signs each message, like database webhooks.
        const { url, secret } = JSON.parse(target) as { url: string; secret: string };
        const body = {
          type: `alert.${state}`,
          rule: { id: rule.id, name: rule.name, severity: rule.severity },
          incident: {
            id: Number(inc.id),
            message: inc.message,
            started_at: inc.started_at,
            resolved_at: inc.resolved_at,
          },
          link,
        };
        const ts = Math.floor(Date.now() / 1000);
        const raw = JSON.stringify(body);
        const res = await this.deps.fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-bauta-signature': `t=${ts},v1=${createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex')}`,
          },
          body: raw,
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await res.body?.cancel();
        return;
      }
      default:
        throw new Error(`Unknown channel kind ${kind}`);
    }
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function format(v: number, kind: string) {
  const unit = RULE_KINDS[kind]?.unit;
  if (unit === 'bytes') {
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let n = v;
    while (n >= 1024 && i < u.length - 1) {
      n /= 1024;
      i++;
    }
    return `${n.toFixed(n < 10 && i ? 1 : 0)} ${u[i]}`;
  }
  if (unit === 'count') return String(Math.round(v));
  return `${Math.round(v * 100) / 100}${unit === '%' ? '%' : ` ${unit}`}`;
}
