import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { dropOldPartitions, ensureDayPartitions } from './partitions.js';

/**
 * API breakdown (M3.5): requests per minute by table (REST tables, RPC functions, storage
 * buckets), by credential (API key, access token, member, role) and by client (the user agent's
 * product and major version, e.g. supabase-js/2, Chrome/131, curl/8). Kept in bauta.api_breakdown,
 * split by day (M3.7).
 *
 * Values come from requests, so their number is bounded: tables are only counted for requests
 * that found what they asked for (not 404), and each dimension keeps at most MAX_VALUES distinct
 * values a minute per server; the rest are counted as "(other)".
 */
export const DIMENSIONS = ['table', 'key', 'client'] as const;
export type Dimension = (typeof DIMENSIONS)[number];
const MAX_VALUES = 300;

interface Cell {
  minute: number;
  dimension: Dimension;
  value: string;
  requests: number;
  errors: number;
  bytes_out: number;
  duration_sum: number;
}

const PRODUCTS: [RegExp, string | null][] = [
  [/\b(supabase-[a-z]+|postgrest-[a-z]+|bauta-[a-z]+)\/(\d+)/i, null],
  [/\b(Edg)\/(\d+)/, 'Edge'],
  [/\b(OPR)\/(\d+)/, 'Opera'],
  [/\b(Firefox)\/(\d+)/, null],
  [/\b(Chrome)\/(\d+)/, null],
  // Safari's own version is in Version/; its Safari/ token is the WebKit build.
  [/\b(Version)\/(\d+)[^]*\bSafari\//, 'Safari'],
  [/\b(Safari)\/(\d+)/, null],
  [
    /\b(curl|Wget|python-requests|python-httpx|aiohttp|okhttp|Dart|axios|node-fetch|undici|Go-http-client|Deno|Bun|PostmanRuntime|insomnia)\/(\d+)/i,
    null,
  ],
];

/** "supabase-js/2.45.1 …" → "supabase-js/2"; browsers by their engine's product; else the first product token. */
export function clientOf(ua: string | undefined): string {
  const s = String(ua ?? '').trim();
  if (!s) return '(none)';
  // Products in order of precedence, since a browser's user agent names several (Edge's says
  // Chrome and Safari too; Chrome's says Safari): the first product here that is present wins.
  for (const [re, name] of PRODUCTS) {
    const m = re.exec(s);
    if (m) return `${name ?? m[1]}/${m[2]}`;
  }
  const first = /^([A-Za-z][A-Za-z0-9._-]{0,40})(?:\/(\d+))?/.exec(s);
  return first ? (first[2] ? `${first[1]}/${first[2]}` : first[1]) : '(other)';
}

/** The table, RPC function or bucket a request was for, if any. */
export function tableOf(route: string, params: unknown): string | null {
  const p = (params ?? {}) as Record<string, string | undefined>;
  if (route === '/rest/v1/rpc/:fn' && p.fn) return `rpc:${p.fn}`;
  if (route.startsWith('/rest/v1/:table') && p.table) return p.table;
  if (route.startsWith('/storage/v1/') && p.bucket) return `bucket:${p.bucket}`;
  if (route.startsWith('/storage/v1/bucket/:id') && p.id) return `bucket:${p.id}`;
  return null;
}

export class ApiBreakdown {
  private cells = new Map<string, Cell>();
  private distinct = new Map<string, Set<string>>(); // `${minute}|${dimension}` → values

  constructor(
    private db: Database,
    private retentionDays: () => number,
  ) {}

  add(dimension: Dimension, value: string | null, status: number, ms: number, bytesOut: number) {
    if (!value) return;
    const minute = Math.floor(Date.now() / 60_000) * 60_000;
    const dk = `${minute}|${dimension}`;
    let seen = this.distinct.get(dk);
    if (!seen) this.distinct.set(dk, (seen = new Set()));
    let v = value.slice(0, 120);
    if (!seen.has(v)) {
      if (seen.size >= MAX_VALUES) v = '(other)';
      seen.add(v);
    }
    const key = `${dk}|${v}`;
    let c = this.cells.get(key);
    if (!c)
      this.cells.set(key, (c = { minute, dimension, value: v, requests: 0, errors: 0, bytes_out: 0, duration_sum: 0 }));
    c.requests++;
    if (status >= 500) c.errors++;
    c.bytes_out += bytesOut;
    c.duration_sum += ms;
  }

  async flush() {
    if (!this.cells.size) return;
    const rows = [...this.cells.values()];
    this.cells.clear();
    const now = Math.floor(Date.now() / 60_000) * 60_000;
    for (const k of this.distinct.keys()) if (Number(k.split('|')[0]) < now) this.distinct.delete(k);
    await this.db.query(
      `INSERT INTO bauta.api_breakdown AS b (at, dimension, value, requests, errors, bytes_out, duration_sum)
       SELECT to_timestamp(minute / 1000.0), dimension, value, requests, errors, bytes_out, duration_sum
         FROM jsonb_to_recordset($1::jsonb) AS x(minute bigint, dimension text, value text, requests bigint, errors bigint,
           bytes_out bigint, duration_sum double precision)
       ON CONFLICT (at, dimension, value) DO UPDATE SET requests = b.requests + EXCLUDED.requests,
         errors = b.errors + EXCLUDED.errors, bytes_out = b.bytes_out + EXCLUDED.bytes_out,
         duration_sum = b.duration_sum + EXCLUDED.duration_sum`,
      [JSON.stringify(rows)],
    );
  }

  /** The top values of a dimension over the last `hours`. */
  async top(dimension: string, hours: number, limit = 50) {
    if (!DIMENSIONS.includes(dimension as Dimension))
      throw new ApiError(400, `by must be one of ${DIMENSIONS.join(', ')}`);
    const h = Math.max(1, Math.min(24 * 90, Math.floor(hours) || 24));
    const rows = (
      await this.db.query(
        `SELECT b.value, sum(b.requests)::bigint AS requests, sum(b.errors)::bigint AS errors,
                sum(b.bytes_out)::bigint AS bytes_out, sum(b.duration_sum) / nullif(sum(b.requests), 0) AS avg_ms,
                CASE WHEN $1 = 'key' AND b.value LIKE 'api_key:%'
                     THEN (SELECT k.name FROM bauta.api_keys k WHERE k.id::text = substr(b.value, 9)) END AS label
           FROM bauta.api_breakdown b
          WHERE b.dimension = $1 AND b.at > now() - make_interval(hours => $2)
          GROUP BY b.value ORDER BY requests DESC LIMIT $3`,
        [dimension, h, Math.min(Math.max(1, limit), 500)],
      )
    ).rows;
    return rows.map((r) => ({
      value: r.value,
      label: r.label ?? null,
      requests: Number(r.requests),
      errors: Number(r.errors),
      error_percent: Number(r.requests) ? Math.round((Number(r.errors) / Number(r.requests)) * 10000) / 100 : 0,
      avg_ms: r.avg_ms === null ? null : Math.round(Number(r.avg_ms) * 10) / 10,
      bytes_out: Number(r.bytes_out),
    }));
  }

  async maintain(now = new Date()) {
    await ensureDayPartitions(this.db, 'api_breakdown', 3, now);
    await dropOldPartitions(this.db, 'api_breakdown', this.retentionDays(), now);
  }
}
