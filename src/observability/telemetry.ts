import { AsyncLocalStorage } from 'node:async_hooks';
import { clientOf, tableOf } from './breakdown.js';
import { randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { onMain, type Database } from '../db/index.js';

/**
 * Telemetry (design 07): the unified log, per-minute request rollups, and request traces.
 *
 * - Every request and every notable event from any service becomes a row in bauta.logs.
 *   Rows are buffered and inserted in batches (every second, or 500 rows), so logging costs a
 *   request no database round trip.
 * - Requests are also counted per minute, route and status class, with a latency histogram, in
 *   memory, and added to bauta.request_stats every 30 seconds. Dashboards and percentiles read
 *   these rollups, which stay small for months.
 * - Each request carries a trace context (W3C traceparent, accepted from the caller or created).
 *   Database queries and function invocations add spans to it. The spans are stored when the
 *   request failed, was slow, was sampled, or an administrator asked for a trace.
 */

export type Level = 'debug' | 'info' | 'warn' | 'error';
export const LEVELS: Level[] = ['debug', 'info', 'warn', 'error'];

export interface LogEntry {
  at?: Date;
  service: string;
  level?: Level;
  event: string;
  request_id?: string | null;
  trace_id?: string | null;
  method?: string | null;
  route?: string | null;
  path?: string | null;
  status?: number | null;
  duration_ms?: number | null;
  bytes_in?: number | null;
  bytes_out?: number | null;
  user_id?: string | null;
  role?: string | null;
  ip?: string | null;
  user_agent?: string | null;
  message?: string | null;
  data?: Record<string, unknown>;
}

/** Latency histogram bucket upper bounds (ms); the last bucket is everything above. */
export const LATENCY_BUCKETS = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];

export interface Span {
  span_id: string;
  parent_id: string | null;
  name: string;
  service: string;
  start: number;
  duration_ms: number;
  status: 'ok' | 'error';
  attrs: Record<string, unknown>;
}

export interface TraceContext {
  traceId: string;
  spanId: string;
  start: number;
  spans: Span[];
  db: { count: number; ms: number; slowest: { sql: string; ms: number }[] };
  /** Store this trace whatever happens (asked for by an administrator, or sampled). */
  keep: boolean;
  /** The caller's span, from its traceparent: the request span's parent (M3.4). */
  parentId?: string;
}

/** The service a route belongs to. */
/**
 * The client's country from the header a CDN or proxy sets (LOG_COUNTRY_HEADER): two letters,
 * upper case. Cloudflare's XX (unknown) and T1 (Tor) are kept as they are.
 */
export function countryOf(req: { headers: Record<string, unknown> }, header: string): { country?: string } {
  if (!header) return {};
  const raw = req.headers[header];
  const v = String(Array.isArray(raw) ? raw[0] : (raw ?? ''))
    .trim()
    .toUpperCase();
  return /^[A-Z][A-Z0-9]$/.test(v) ? { country: v } : {};
}

export function serviceOf(route: string): string {
  if (route.startsWith('/rest/v1')) return 'api';
  if (route.startsWith('/auth/v1')) return 'auth';
  if (route.startsWith('/storage/v1')) return 'storage';
  if (route.startsWith('/realtime/v1')) return 'realtime';
  if (route.startsWith('/functions/v1')) return 'functions';
  if (route.startsWith('/sentinel/v1')) return 'security';
  if (route.startsWith('/webhooks/v1')) return 'webhooks';
  if (route.startsWith('/admin/v1') || route.startsWith('/studio')) return 'admin';
  return 'system';
}

/**
 * The event name of an HTTP request: "http", or for sign-in endpoints what happened
 * (auth.signup, auth.login.password, auth.refresh, auth.oauth, auth.mfa...).
 */
export function eventOf(method: string, route: string, url: string): string {
  if (!route.startsWith('/auth/v1/')) return 'http';
  const q = new URLSearchParams(url.split('?')[1] ?? '');
  if (route === '/auth/v1/token') {
    const g = q.get('grant_type') ?? 'unknown';
    return g === 'refresh_token' ? 'auth.refresh' : `auth.login.${g.replace(/[^a-z_]/g, '')}`;
  }
  if (route === '/auth/v1/signup') return 'auth.signup';
  if (route === '/auth/v1/logout') return 'auth.logout';
  if (route === '/auth/v1/verify') return 'auth.verify';
  if (route === '/auth/v1/otp') return 'auth.otp.send';
  if (route === '/auth/v1/recover') return 'auth.recover';
  if (route.startsWith('/auth/v1/callback') || route.startsWith('/auth/v1/authorize')) return 'auth.oauth';
  if (route.startsWith('/auth/v1/factors'))
    return method === 'POST' && route.endsWith('/verify') ? 'auth.mfa.verify' : 'auth.mfa';
  if (route.startsWith('/auth/v1/passkeys')) return 'auth.passkey';
  if (route.startsWith('/auth/v1/admin')) return 'auth.admin';
  return 'http';
}

/** The route key requests are counted under (sign-in grants are told apart). */
function rollupRoute(route: string, url: string) {
  if (route !== '/auth/v1/token') return route;
  const g = new URLSearchParams(url.split('?')[1] ?? '').get('grant_type') ?? '';
  return `${route}?grant_type=${g.replace(/[^a-z_]/g, '').slice(0, 30)}`;
}

const hex = (n: number) => randomBytes(n).toString('hex');
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** Paths not worth logging: health probes and Studio's static files. */
const QUIET = /^\/(health|studio\/(app|styles|favicon)|metrics$)/;

interface Rollup {
  minute: number;
  service: string;
  route: string;
  method: string;
  cls: number;
  count: number;
  bytesIn: number;
  bytesOut: number;
  durationSum: number;
  buckets: number[];
}

export interface TelemetryConfig {
  logRequests: boolean;
  logIps: boolean;
  /** Request header with the client's country (LOG_COUNTRY_HEADER); '' or unset for none. */
  logCountryHeader?: string;
  /** Fraction of ordinary requests whose trace is stored (0–1). */
  traceSampleRate: number;
  /** Requests at least this slow have their trace stored. */
  traceSlowMs: number;
}

export class Telemetry {
  private buffer: LogEntry[] = [];
  private spans: (Span & { trace_id: string })[] = [];
  private rollups = new Map<string, Rollup>();
  /** Requests and errors per credential per minute (behavioural baselines). */
  private credentials = new Map<string, { minute: number; credential: string; requests: number; errors: number }>();
  private timers: NodeJS.Timeout[] = [];
  private flushing?: Promise<void>;
  readonly als = new AsyncLocalStorage<TraceContext>();
  /** Called with each new log row (live tail, alerts). */
  private listeners: ((e: LogEntry) => void)[] = [];
  /** Requests by table, credential and client (M3.5). */
  breakdown?: import('./breakdown.js').ApiBreakdown;
  /** Stored spans are also handed here (OTLP trace export, M3.4). */
  exporter?: { add(spans: import('./otlp-traces.js').ExportSpan[]): void };

  constructor(
    private db: Database,
    readonly cfg: TelemetryConfig,
    private warn: (m: string) => void,
  ) {}

  start() {
    this.timers.push(
      setInterval(() => void this.flush(), 1000),
      setInterval(() => void this.flushRollups(), 30_000),
    );
    for (const t of this.timers) t.unref();
  }

  async stop() {
    for (const t of this.timers) clearInterval(t);
    await this.flush();
    await this.flushRollups();
  }

  onLog(fn: (e: LogEntry) => void) {
    this.listeners.push(fn);
  }

  /** Record an event (any service). */
  log(e: LogEntry) {
    const ctx = this.als.getStore();
    const row: LogEntry = { at: new Date(), level: 'info', trace_id: ctx?.traceId ?? null, ...e };
    if (!this.cfg.logIps) row.ip = null;
    this.buffer.push(row);
    for (const l of this.listeners) l(row);
    if (this.buffer.length >= 500) void onMain(() => this.flush());
  }

  // ------------------------------------------------------------------ traces

  /** onRequest: start (or continue) a trace for this request. */
  beginRequest(req: FastifyRequest, reply: FastifyReply) {
    const m = TRACEPARENT.exec(String(req.headers.traceparent ?? ''));
    const traceId = m && m[1] !== '0'.repeat(32) ? m[1] : hex(16);
    const ctx: TraceContext = {
      traceId,
      spanId: hex(8),
      ...(m && m[1] !== '0'.repeat(32) && m[2] !== '0'.repeat(16) ? { parentId: m[2] } : {}),
      start: performance.now(),
      spans: [],
      db: { count: 0, ms: 0, slowest: [] },
      // The caller's sampling decision is respected (W3C trace context), as is our own sample.
      keep: Math.random() < this.cfg.traceSampleRate || (m !== null && (parseInt(m[3], 16) & 1) === 1),
    };
    this.als.enterWith(ctx);
    (req as FastifyRequest & { trace?: TraceContext }).trace = ctx;
    reply.header('traceparent', `00-${traceId}-${ctx.spanId}-0${ctx.keep ? 1 : 0}`);
  }

  /** The current trace, if any (for propagating it to functions and outbound calls). */
  current(): TraceContext | undefined {
    return this.als.getStore();
  }

  /** A W3C traceparent continuing the current trace from a new span. */
  childTraceparent(spanId: string): string | undefined {
    const ctx = this.current();
    return ctx ? `00-${ctx.traceId}-${spanId}-0${ctx.keep ? 1 : 0}` : undefined;
  }

  newSpanId() {
    return hex(8);
  }

  /** Add a finished span to the current trace. */
  addSpan(s: Omit<Span, 'span_id' | 'parent_id'> & { span_id?: string; parent_id?: string | null }) {
    const ctx = this.current();
    if (!ctx) return;
    ctx.spans.push({ span_id: s.span_id ?? hex(8), parent_id: s.parent_id ?? ctx.spanId, ...s } as Span);
  }

  /** Add a span to a trace from outside its request (work that finishes after the response). */
  addDetachedSpan(traceId: string, s: Span) {
    this.spans.push({ trace_id: traceId, ...s });
  }

  /** Database instrumentation: called for every query. */
  query(sql: string, ms: number, error?: unknown) {
    const ctx = this.current();
    if (!ctx) return;
    ctx.db.count++;
    ctx.db.ms += ms;
    if (ms >= 20 || error) {
      ctx.spans.push({
        span_id: hex(8),
        parent_id: ctx.spanId,
        name: 'db.query',
        service: 'database',
        start: performance.now() - ms,
        duration_ms: ms,
        status: error ? 'error' : 'ok',
        attrs: {
          sql: sql.replace(/\s+/g, ' ').slice(0, 500),
          ...(error ? { error: String((error as Error).message ?? error).slice(0, 300) } : {}),
        },
      });
    }
  }

  /** onResponse: log the request, count it, and keep its trace when it is interesting. */
  endRequest(req: FastifyRequest, reply: FastifyReply) {
    const route = req.routeOptions.url ?? 'unmatched';
    if (QUIET.test(req.url) && reply.statusCode < 400) return;
    const ctx = (req as FastifyRequest & { trace?: TraceContext }).trace;
    const duration = reply.elapsedTime;
    const status = reply.statusCode;
    const service = serviceOf(route);
    const claims = req.callerClaims;
    const len = (v: unknown) => {
      const n = Number(Array.isArray(v) ? v[0] : v);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    const bytesIn = len(req.headers['content-length']);
    const bytesOut = req.method === 'HEAD' ? 0 : len(reply.getHeader('content-length'));
    this.count(service, rollupRoute(route, req.url), req.method, status, duration, bytesIn, bytesOut);
    this.countCredential(credentialOf(req), status);
    if (this.breakdown) {
      const b = this.breakdown;
      // A table that was not found is not counted (random names would only fill the table).
      if (status !== 404) b.add('table', tableOf(route, req.params), status, duration, bytesOut);
      b.add('key', credentialOf(req), status, duration, bytesOut);
      b.add('client', clientOf(req.headers['user-agent'] as string | undefined), status, duration, bytesOut);
    }
    if (this.cfg.logRequests) {
      const uid = claims?.sub && /^[0-9a-f-]{36}$/.test(claims.sub) ? claims.sub : null;
      this.log({
        service,
        level: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
        event: eventOf(req.method, route, req.url),
        request_id: req.id,
        trace_id: ctx?.traceId ?? null,
        method: req.method,
        route,
        path: redact(req.url).slice(0, 1000),
        status,
        duration_ms: Math.round(duration * 10) / 10,
        bytes_in: bytesIn || null,
        bytes_out: bytesOut || null,
        user_id: uid,
        role: claims?.role ?? null,
        ip: req.ip ?? null,
        user_agent: String(req.headers['user-agent'] ?? '').slice(0, 300) || null,
        data: {
          ...(ctx && ctx.db.count ? { db_queries: ctx.db.count, db_ms: Math.round(ctx.db.ms) } : {}),
          ...countryOf(req, this.cfg.logCountryHeader ?? ''),
        },
      });
    }
    if (!ctx) return;
    const forced = req.headers['x-bauta-trace'] === '1' && claims?.role === 'service_role';
    if (ctx.keep || forced || status >= 500 || duration >= this.cfg.traceSlowMs) {
      this.spans.push({
        trace_id: ctx.traceId,
        span_id: ctx.spanId,
        parent_id: ctx.parentId ?? null,
        name: `${req.method} ${route}`,
        service,
        start: ctx.start,
        duration_ms: duration,
        status: status >= 500 ? 'error' : 'ok',
        attrs: {
          status,
          request_id: req.id,
          path: redact(req.url).slice(0, 500),
          db_queries: ctx.db.count,
          db_ms: Math.round(ctx.db.ms),
        },
      });
      for (const s of ctx.spans) this.spans.push({ trace_id: ctx.traceId, ...s });
    }
  }

  private countCredential(credential: string | null, status: number) {
    if (!credential) return;
    const minute = Math.floor(Date.now() / 60_000) * 60_000;
    const key = `${minute}|${credential}`;
    let r = this.credentials.get(key);
    if (!r) this.credentials.set(key, (r = { minute, credential, requests: 0, errors: 0 }));
    r.requests++;
    if (status >= 400) r.errors++;
  }

  private count(
    service: string,
    route: string,
    method: string,
    status: number,
    ms: number,
    bytesIn: number,
    bytesOut: number,
  ) {
    const minute = Math.floor(Date.now() / 60_000) * 60_000;
    const cls = Math.floor(status / 100);
    const key = `${minute}|${service}|${route}|${method}|${cls}`;
    let r = this.rollups.get(key);
    if (!r) {
      r = {
        minute,
        service,
        route,
        method,
        cls,
        count: 0,
        bytesIn: 0,
        bytesOut: 0,
        durationSum: 0,
        buckets: new Array(LATENCY_BUCKETS.length + 1).fill(0),
      };
      this.rollups.set(key, r);
    }
    r.count++;
    r.bytesIn += bytesIn;
    r.bytesOut += bytesOut;
    r.durationSum += ms;
    let i = LATENCY_BUCKETS.findIndex((b) => ms <= b);
    if (i < 0) i = LATENCY_BUCKETS.length;
    r.buckets[i]++;
  }

  // ------------------------------------------------------------------ writing

  async flush(): Promise<void> {
    while (this.flushing) await this.flushing;
    if (!this.buffer.length && !this.spans.length) return;
    const rows = this.buffer;
    const spans = this.spans;
    this.buffer = [];
    this.spans = [];
    this.flushing = (async () => {
      try {
        if (rows.length)
          await this.db.query(
            `INSERT INTO bauta.logs (at, service, level, event, request_id, trace_id, method, route, path, status,
               duration_ms, bytes_in, bytes_out, user_id, role, ip, user_agent, message, data)
             SELECT at, service, level, event, request_id, trace_id, method, route, path, status, duration_ms, bytes_in,
                    bytes_out, user_id, role, ip, user_agent, message, coalesce(data, '{}')
               FROM jsonb_to_recordset($1::jsonb) AS x(at timestamptz, service text, level text, event text, request_id text,
                 trace_id text, method text, route text, path text, status int, duration_ms real, bytes_in bigint,
                 bytes_out bigint, user_id uuid, role text, ip text, user_agent text, message text, data jsonb)`,
            [JSON.stringify(rows)],
          );
        if (spans.length) {
          const origin = Date.now() - performance.now();
          this.exporter?.add(spans.map((s) => ({ ...s, start_ms: origin + s.start })));
          await this.db.query(
            `INSERT INTO bauta.spans (trace_id, span_id, parent_id, name, service, start_at, duration_ms, status, attrs)
             SELECT trace_id, span_id, parent_id, name, service, to_timestamp(start_ms / 1000.0), duration_ms, status, attrs
               FROM jsonb_to_recordset($1::jsonb) AS x(trace_id text, span_id text, parent_id text, name text, service text,
                 start_ms double precision, duration_ms real, status text, attrs jsonb)
             ON CONFLICT DO NOTHING`,
            [JSON.stringify(spans.map((s) => ({ ...s, start_ms: origin + s.start })))],
          );
        }
      } catch (e) {
        this.warn(`telemetry: ${rows.length} log rows and ${spans.length} spans not written: ${(e as Error).message}`);
      }
    })();
    try {
      await this.flushing;
    } finally {
      this.flushing = undefined;
    }
  }

  async flushRollups() {
    await this.breakdown
      ?.flush()
      .catch((e) => this.warn(`telemetry: API breakdown not written: ${(e as Error).message}`));
    if (this.credentials.size) {
      const creds = [...this.credentials.values()];
      this.credentials.clear();
      await this.db
        .query(
          `INSERT INTO bauta.credential_stats AS s (minute, credential, requests, errors)
           SELECT to_timestamp(minute / 1000.0), credential, requests, errors
             FROM jsonb_to_recordset($1::jsonb) AS x(minute bigint, credential text, requests bigint, errors bigint)
           ON CONFLICT (minute, credential) DO UPDATE SET requests = s.requests + EXCLUDED.requests, errors = s.errors + EXCLUDED.errors`,
          [JSON.stringify(creds)],
        )
        .catch((e) => this.warn(`telemetry: credential statistics not written: ${(e as Error).message}`));
    }
    if (!this.rollups.size) return;
    const rows = [...this.rollups.values()];
    this.rollups.clear();
    try {
      await this.db.query(
        `INSERT INTO bauta.request_stats AS s (minute, service, route, method, status_class, count, bytes_in, bytes_out, duration_sum, buckets)
         SELECT to_timestamp(minute / 1000.0), service, route, method, cls, count, bytes_in, bytes_out, duration_sum,
                ARRAY(SELECT jsonb_array_elements_text(buckets)::bigint)
           FROM jsonb_to_recordset($1::jsonb) AS x(minute bigint, service text, route text, method text, cls smallint,
             count bigint, bytes_in bigint, bytes_out bigint, duration_sum double precision, buckets jsonb)
         ON CONFLICT (minute, service, route, method, status_class) DO UPDATE SET
           count = s.count + EXCLUDED.count, bytes_in = s.bytes_in + EXCLUDED.bytes_in,
           bytes_out = s.bytes_out + EXCLUDED.bytes_out, duration_sum = s.duration_sum + EXCLUDED.duration_sum,
           buckets = ARRAY(SELECT a + b FROM unnest(s.buckets, EXCLUDED.buckets) AS u(a, b))`,
        [
          JSON.stringify(
            rows.map((r) => ({
              minute: r.minute,
              service: r.service,
              route: r.route.slice(0, 200),
              method: r.method,
              cls: r.cls,
              count: r.count,
              bytes_in: r.bytesIn,
              bytes_out: r.bytesOut,
              duration_sum: r.durationSum,
              buckets: r.buckets,
            })),
          ),
        ],
      );
    } catch (e) {
      this.warn(`telemetry: request statistics not written: ${(e as Error).message}`);
    }
  }
}

/**
 * Who made a request, for per-credential baselines: an admin token or member, an API key, the
 * service key, or the role of an end-user JWT (users are not tracked one by one).
 */
export function credentialOf(req: FastifyRequest): string | null {
  const a = req.adminActor;
  if (a) return a.kind === 'service_key' ? 'service_role' : a.id ? `${a.kind}:${a.id}` : null;
  const c = req.callerClaims as { role?: string; api_key?: string } | undefined;
  if (!c?.role) return null;
  if (c.api_key && c.api_key !== 'internal') return `api_key:${c.api_key}`;
  return c.role === 'service_role' ? 'service_role' : `role:${c.role}`;
}

/** Remove credentials from URLs before they are logged. */
export function redact(url: string): string {
  return url.replace(
    /([?&](?:apikey|access_token|token|refresh_token|code|password|key|secret|signature|X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token)=)[^&]*/gi,
    '$1[redacted]',
  );
}

/** Approximate a percentile (0–1) from histogram counts. */
export function percentile(buckets: number[], p: number): number | null {
  const total = buckets.reduce((a, b) => a + b, 0);
  if (!total) return null;
  const want = p * total;
  let seen = 0;
  for (let i = 0; i < buckets.length; i++) {
    const before = seen;
    seen += buckets[i];
    if (seen >= want && buckets[i] > 0) {
      const lo = i === 0 ? 0 : LATENCY_BUCKETS[i - 1];
      const hi = i < LATENCY_BUCKETS.length ? LATENCY_BUCKETS[i] : LATENCY_BUCKETS[LATENCY_BUCKETS.length - 1] * 2;
      // Linear within the bucket.
      return Math.round((lo + ((want - before) / buckets[i]) * (hi - lo)) * 10) / 10;
    }
  }
  return null;
}
