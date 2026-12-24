import { createHash } from 'node:crypto';
import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { dropOldPartitions, ensureDayPartitions } from './partitions.js';

/**
 * Error tracking (M3.2). Errors are captured where they happen (an unhandled server error behind a
 * 500, a function that threw) with their stack, and grouped by a fingerprint of what caused them,
 * not of what they said: two errors thrown at the same place with different ids or values in the
 * message form one group.
 *
 * - Fingerprint: the error's type and its top in-app stack frames with line and column numbers,
 *   query strings and hashes taken out (so a rebuild or redeploy keeps the group); without a
 *   stack, the message with numbers, ids, quoted values and hex taken out.
 * - A group has first and last seen, a count, a status (open, resolved, ignored) and the trace of
 *   its latest occurrence. A resolved group that happens again reopens as a regression.
 * - Occurrences are kept in bauta.error_events, split by day (M3.7): at most `perGroupPerMinute`
 *   a minute per group are stored, every one is counted.
 *
 * Messages and stacks are scrubbed of credentials before they are stored.
 */
export type ErrorSource = 'server' | 'function';

export interface CapturedError {
  source: ErrorSource;
  /** e.g. "TypeError: Cannot read properties of undefined (reading 'id')". */
  message: string;
  stack?: string | null;
  /** The service and route (server) or the function name (function). */
  service?: string | null;
  route?: string | null;
  trace_id?: string | null;
  request_id?: string | null;
  release?: string | null;
  node?: string | null;
}

const MAX_MESSAGE = 2000;
const MAX_STACK = 8000;

/** Take credentials out of text that may be stored and shown: bearer tokens, JWTs, keys in URLs, DSNs. */
export function scrub(text: string): string {
  return text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[jwt]')
    .replace(/\b(sb_secret_|sb_publishable_|bauta_[a-z]+_)[A-Za-z0-9_-]{8,}/g, '$1[redacted]')
    .replace(/(\/\/[^\s:/@]+:)[^\s@/]+@/g, '$1[redacted]@')
    .replace(
      /([?&](?:apikey|access_token|token|refresh_token|code|password|key|secret|signature)=)[^&\s]*/gi,
      '$1[redacted]',
    )
    .replace(/("?(?:password|secret|token|api_?key)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,}&]+)/gi, '$1[redacted]');
}

/** The stack frames that point at code (not at Node, Deno or dependencies), normalised. */
export function frames(stack: string): string[] {
  const out: string[] = [];
  for (const raw of stack.split('\n').slice(1)) {
    const line = raw.trim();
    if (!line.startsWith('at ')) continue;
    if (/node:internal|node_modules|ext:|deno:|\bnative\b|<anonymous>$/.test(line)) continue;
    out.push(
      line
        .replace(/\?[^:)\s]*/g, '') // query strings (cache busters)
        .replace(/:\d+(:\d+)?(\)?)$/, '$2') // line and column
        .replace(/file:\/\/\/?[^)\s]*\/(functions|src|dist)\//, '$1/') // the install path
        .replace(/[0-9a-f]{16,}/g, '…'), // content hashes in paths
    );
    if (out.length === 5) break;
  }
  return out;
}

/** The message with what changes between occurrences taken out. */
export function normaliseMessage(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/"[^"]*"|'[^']*'|`[^`]*`/g, '<value>')
    .replace(/\b0x[0-9a-f]+\b|\b[0-9a-f]{12,}\b/gi, '<hex>')
    .replace(/\d+(\.\d+)?/g, '<n>')
    .slice(0, 300);
}

/** The error type: "TypeError" from "TypeError: …" (or "Error"). */
const typeOf = (message: string) => /^([A-Z][A-Za-z0-9_]*(?:Error|Exception)|Error)\b/.exec(message)?.[1] ?? 'Error';

export function fingerprint(e: Pick<CapturedError, 'source' | 'message' | 'stack' | 'service'>): string {
  const f = e.stack ? frames(e.stack) : [];
  const basis = [e.source, e.source === 'function' ? (e.service ?? '') : '', typeOf(e.message)];
  basis.push(...(f.length ? f : [normaliseMessage(e.message)]));
  return createHash('sha256').update(basis.join('\n')).digest('hex').slice(0, 32);
}

export interface ErrorGroup {
  fingerprint: string;
  source: ErrorSource;
  title: string;
  culprit: string | null;
  service: string | null;
  status: 'open' | 'resolved' | 'ignored';
  count: number;
  first_seen: string;
  last_seen: string;
  last_trace_id: string | null;
  regressed_at: string | null;
  regressions: number;
  resolved_at: string | null;
  resolved_by: string | null;
}

export class ErrorTracker {
  private pending: CapturedError[] = [];
  private stored = new Map<string, number>(); // fingerprint → events stored this minute
  private minute = 0;
  private timer?: NodeJS.Timeout;
  private flushing?: Promise<void>;
  onRegression?: (g: { fingerprint: string; title: string; source: string }) => void;

  constructor(
    private db: Database,
    private opts: { retentionDays: () => number; perGroupPerMinute?: number; release?: string; node?: string },
  ) {}

  start() {
    this.timer = setInterval(() => void this.flush(), 2000);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    await this.flush();
  }

  /** Queue an error (never throws, never waits: called on the request path). */
  capture(e: CapturedError) {
    if (this.pending.length >= 1000) return; // a storm: the groups already show it
    this.pending.push({
      ...e,
      message: scrub(String(e.message || 'Error')).slice(0, MAX_MESSAGE),
      stack: e.stack ? scrub(e.stack).slice(0, MAX_STACK) : null,
      release: e.release ?? this.opts.release ?? null,
      node: e.node ?? this.opts.node ?? null,
    });
  }

  /** Write what is queued: groups upserted, occurrences stored up to the per-minute cap. */
  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (!this.pending.length) return;
    this.flushing = this.write().finally(() => (this.flushing = undefined));
    return this.flushing;
  }

  private async write() {
    const batch = this.pending.splice(0);
    const minute = Math.floor(Date.now() / 60_000);
    if (minute !== this.minute) {
      this.minute = minute;
      this.stored.clear();
    }
    const cap = this.opts.perGroupPerMinute ?? 20;
    for (const e of batch) {
      const fp = fingerprint(e);
      const f = e.stack ? frames(e.stack) : [];
      try {
        const g = (
          await this.db.query<{ status: string; regressed: boolean; title: string }>(
            `INSERT INTO bauta.error_groups AS g (fingerprint, source, title, culprit, service, last_trace_id, sample_stack)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (fingerprint) DO UPDATE SET
               count = g.count + 1, last_seen = now(), last_trace_id = coalesce(EXCLUDED.last_trace_id, g.last_trace_id),
               title = EXCLUDED.title, sample_stack = coalesce(EXCLUDED.sample_stack, g.sample_stack),
               status = CASE WHEN g.status = 'resolved' THEN 'open' ELSE g.status END,
               regressed_at = CASE WHEN g.status = 'resolved' THEN now() ELSE g.regressed_at END,
               regressions = g.regressions + (g.status = 'resolved')::int
             RETURNING status, title, coalesce(regressed_at = now(), false) AS regressed`,
            [
              fp,
              e.source,
              e.message.slice(0, 300),
              f[0]?.replace(/^at /, '') ?? null,
              e.service ?? null,
              e.trace_id ?? null,
              e.stack,
            ],
          )
        ).rows[0];
        if (g.regressed) this.onRegression?.({ fingerprint: fp, title: g.title, source: e.source });
        const n = this.stored.get(fp) ?? 0;
        if (n >= cap) continue;
        this.stored.set(fp, n + 1);
        await this.db.query(
          `INSERT INTO bauta.error_events (at, fingerprint, message, stack, service, route, trace_id, request_id, release, node)
           VALUES (now(), $1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            fp,
            e.message,
            e.stack,
            e.service ?? null,
            e.route ?? null,
            e.trace_id ?? null,
            e.request_id ?? null,
            e.release,
            e.node,
          ],
        );
      } catch {
        // The database is down or the table is missing: the log line written next to it remains.
      }
    }
  }

  async groups(q: { status?: string; source?: string; search?: string; limit?: number } = {}): Promise<ErrorGroup[]> {
    const r = await this.db.query<ErrorGroup>(
      `SELECT fingerprint, source, title, culprit, service, status, count::int, first_seen, last_seen, last_trace_id,
              regressed_at, regressions, resolved_at, resolved_by
         FROM bauta.error_groups
        WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR source = $2)
          AND ($3::text IS NULL OR title ILIKE '%' || $3 || '%' OR culprit ILIKE '%' || $3 || '%')
        ORDER BY last_seen DESC LIMIT $4`,
      [q.status ?? null, q.source ?? null, q.search ?? null, Math.min(q.limit ?? 100, 500)],
    );
    return r.rows;
  }

  async group(fp: string) {
    if (!/^[0-9a-f]{32}$/.test(fp)) throw new ApiError(400, 'A fingerprint is 32 hex characters');
    const g = (await this.db.query(`SELECT * FROM bauta.error_groups WHERE fingerprint = $1`, [fp])).rows[0];
    if (!g) throw new ApiError(404, 'No such error group', 'error_group_not_found');
    const events = (
      await this.db.query(
        `SELECT at, message, stack, service, route, trace_id, request_id, release, node FROM bauta.error_events
          WHERE fingerprint = $1 ORDER BY at DESC LIMIT 50`,
        [fp],
      )
    ).rows;
    // Occurrences per hour over the last day (all of them are counted only on the group; this is the stored sample).
    const hourly = (
      await this.db.query(
        `SELECT date_trunc('hour', at) AS hour, count(*)::int AS n FROM bauta.error_events
          WHERE fingerprint = $1 AND at > now() - interval '24 hours' GROUP BY 1 ORDER BY 1`,
        [fp],
      )
    ).rows;
    const releases = (
      await this.db.query(
        `SELECT release, min(at) AS first_seen, max(at) AS last_seen, count(*)::int AS n FROM bauta.error_events
          WHERE fingerprint = $1 GROUP BY release ORDER BY min(at)`,
        [fp],
      )
    ).rows;
    return { ...g, count: Number(g.count), events, hourly, releases };
  }

  async setStatus(fp: string, status: string, by: string) {
    if (!['open', 'resolved', 'ignored'].includes(status))
      throw new ApiError(400, 'status must be open, resolved or ignored');
    await this.group(fp);
    return (
      await this.db.query(
        `UPDATE bauta.error_groups SET status = $2,
                resolved_at = CASE WHEN $2 = 'resolved' THEN now() ELSE NULL END,
                resolved_by = CASE WHEN $2 = 'resolved' THEN $3 ELSE NULL END
          WHERE fingerprint = $1 RETURNING *`,
        [fp, status, by],
      )
    ).rows[0];
  }

  /** New and regressed groups in the last `minutes` (for the `error_groups_new` alert rule). */
  async newGroups(minutes: number, source?: string): Promise<number> {
    const r = await this.db.query<{ n: string }>(
      `SELECT count(*) AS n FROM bauta.error_groups
        WHERE status = 'open' AND (first_seen > now() - make_interval(mins => $1) OR regressed_at > now() - make_interval(mins => $1))
          AND ($2::text IS NULL OR source = $2)`,
      [minutes, source ?? null],
    );
    return Number(r.rows[0].n);
  }

  /** Partitions ahead, old days dropped, groups unseen past retention deleted (call on one server). */
  async maintain(now = new Date()) {
    await ensureDayPartitions(this.db, 'error_events', 3, now);
    await dropOldPartitions(this.db, 'error_events', this.opts.retentionDays(), now);
    await this.db.query(`DELETE FROM bauta.error_groups WHERE last_seen < now() - make_interval(days => $1)`, [
      this.opts.retentionDays(),
    ]);
  }
}
