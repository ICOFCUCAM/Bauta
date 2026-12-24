/**
 * OTLP trace export (M3.4). The spans this server stores (bauta.spans: requests, database queries,
 * functions, webhooks, Realtime joins) are also sent to an OpenTelemetry collector over OTLP/HTTP
 * JSON (POST <endpoint>, the /v1/traces resource), configured with the standard variables
 * (OTEL_EXPORTER_OTLP_TRACES_ENDPOINT or OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS,
 * OTEL_SERVICE_NAME).
 *
 * Every server sends its own spans: they are queued in memory, sent in batches every few seconds,
 * and kept for the next attempt when the collector fails (up to MAX_QUEUE; the oldest are dropped
 * and counted beyond that). Only spans that are stored are exported, so the sampling decision
 * (TRACE_SAMPLE_RATE, slow and failed requests, callers' sampled flag) is the same in both.
 */
export interface ExportSpan {
  trace_id: string;
  span_id: string;
  parent_id: string | null;
  name: string;
  service: string;
  /** Start, milliseconds since the epoch. */
  start_ms: number;
  duration_ms: number;
  status: 'ok' | 'error';
  attrs: Record<string, unknown>;
}

const MAX_QUEUE = 10_000;
const BATCH = 512;

export interface OtlpConfig {
  endpoint: string;
  headers: Record<string, string>;
  serviceName: string;
}

const nanos = (ms: number) => (BigInt(Math.round(ms * 1000)) * 1000n).toString();

function attr(key: string, v: unknown) {
  if (typeof v === 'boolean') return { key, value: { boolValue: v } };
  if (typeof v === 'number')
    return Number.isInteger(v) ? { key, value: { intValue: String(v) } } : { key, value: { doubleValue: v } };
  return { key, value: { stringValue: typeof v === 'string' ? v : JSON.stringify(v) } };
}

/** OpenTelemetry span kinds: a request answered is SERVER, a call made is CLIENT. */
function kindOf(s: ExportSpan): number {
  // A request answered: "GET /rest/v1/…" (its parent, if any, is the caller's span).
  if (!s.parent_id || /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) \//.test(s.name) || s.service === 'realtime') return 2; // SERVER
  if (s.service === 'db' || s.name.startsWith('webhook') || s.name.startsWith('fetch')) return 3; // CLIENT
  return 1; // INTERNAL
}

/** The OTLP/HTTP JSON body for some spans. */
export function otlpBody(spans: ExportSpan[], serviceName: string, version: string) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            attr('service.name', serviceName),
            attr('service.version', version),
            attr('telemetry.sdk.name', 'bauta'),
          ],
        },
        scopeSpans: [
          {
            scope: { name: 'bauta', version },
            spans: spans.map((s) => ({
              traceId: s.trace_id,
              spanId: s.span_id,
              ...(s.parent_id ? { parentSpanId: s.parent_id } : {}),
              name: s.name,
              kind: kindOf(s),
              startTimeUnixNano: nanos(s.start_ms),
              endTimeUnixNano: nanos(s.start_ms + s.duration_ms),
              attributes: [
                attr('bauta.service', s.service),
                ...Object.entries(s.attrs ?? {})
                  .filter(([, v]) => v !== null && v !== undefined)
                  .slice(0, 64)
                  .map(([k, v]) => attr(k.includes('.') ? k : `bauta.${k}`, v)),
              ],
              status: s.status === 'error' ? { code: 2 } : { code: 1 },
            })),
          },
        ],
      },
    ],
  };
}

export class OtlpTraceExporter {
  private queue: ExportSpan[] = [];
  private timer?: NodeJS.Timeout;
  private sending?: Promise<void>;
  readonly stats = {
    exported: 0,
    dropped: 0,
    failures: 0,
    lastError: null as string | null,
    lastExportAt: null as string | null,
  };

  constructor(
    private cfg: OtlpConfig,
    private version: string,
    private fetchFn: typeof fetch = fetch,
    private warn: (m: string) => void = () => {},
  ) {}

  get enabled() {
    return !!this.cfg.endpoint;
  }

  start() {
    if (!this.enabled) return;
    this.timer = setInterval(() => void this.flush(), 5000);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    await this.flush();
  }

  add(spans: ExportSpan[]) {
    if (!this.enabled || !spans.length) return;
    this.queue.push(...spans);
    if (this.queue.length > MAX_QUEUE) {
      const over = this.queue.length - MAX_QUEUE;
      this.queue.splice(0, over);
      this.stats.dropped += over;
    }
  }

  /** Send what is queued, in batches; a failure keeps the rest for the next attempt. */
  async flush(): Promise<void> {
    if (this.sending) return this.sending;
    if (!this.queue.length) return;
    this.sending = (async () => {
      while (this.queue.length) {
        const batch = this.queue.slice(0, BATCH);
        try {
          const res = await this.fetchFn(this.cfg.endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...this.cfg.headers },
            body: JSON.stringify(otlpBody(batch, this.cfg.serviceName, this.version)),
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) throw new Error(`the collector answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
          // A collector that refuses some spans in a 200 (partial success) has them dropped there.
          this.queue.splice(0, batch.length);
          this.stats.exported += batch.length;
          this.stats.lastExportAt = new Date().toISOString();
          this.stats.lastError = null;
        } catch (e) {
          this.stats.failures++;
          const msg = (e as Error).message.slice(0, 300);
          if (this.stats.lastError !== msg) this.warn(`OTLP trace export: ${msg} (will retry)`);
          this.stats.lastError = msg;
          return;
        }
      }
    })().finally(() => (this.sending = undefined));
    return this.sending;
  }

  status() {
    return {
      enabled: this.enabled,
      endpoint: this.enabled ? redactEndpoint(this.cfg.endpoint) : null,
      service_name: this.cfg.serviceName,
      queued: this.queue.length,
      exported: this.stats.exported,
      dropped: this.stats.dropped,
      failures: this.stats.failures,
      last_error: this.stats.lastError,
      last_export_at: this.stats.lastExportAt,
    };
  }
}

/** The endpoint without credentials or a query string. */
function redactEndpoint(u: string) {
  try {
    const x = new URL(u);
    return `${x.protocol}//${x.host}${x.pathname}`;
  } catch {
    return '[invalid]';
  }
}
