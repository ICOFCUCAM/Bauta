import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db/index.js';

/**
 * Storage request log and analytics (design 06).
 *
 * Every request under /storage/v1 is recorded with who made it, the bucket and object, status,
 * bytes in and out, duration and (for image renders) cache hits. Rows are buffered and written in
 * batches, so logging adds no database round trip to a request. Kept STORAGE_LOG_RETENTION_DAYS.
 * Bucket sizes are snapshotted daily (storage.usage_daily) for growth charts.
 */

interface Entry {
  at: Date;
  request_id: string;
  method: string;
  operation: string;
  bucket_id: string | null;
  name: string | null;
  status: number;
  bytes_in: number;
  bytes_out: number;
  duration_ms: number;
  role: string | null;
  user_id: string | null;
  ip: string | null;
  user_agent: string | null;
  cache: string | null;
}

/** What a route does, from its pattern: "upload", "download", "s3:PutObject"... */
export function operationOf(method: string, route: string, url: string): string {
  if (route.startsWith('/storage/v1/s3')) {
    const q = url.split('?')[1] ?? '';
    const path = url
      .split('?')[0]
      .replace(/^\/storage\/v1\/s3\/?/, '')
      .replace(/^([^/]+)\/$/, '$1');
    const hasKey = path.includes('/');
    if (!path) return 's3:ListBuckets';
    if (!hasKey) {
      if (method === 'GET') return /(^|&)uploads/.test(q) ? 's3:ListMultipartUploads' : 's3:ListObjects';
      if (method === 'POST') return 's3:DeleteObjects';
      return { HEAD: 's3:HeadBucket', PUT: 's3:CreateBucket', DELETE: 's3:DeleteBucket' }[method] ?? 's3:Bucket';
    }
    if (/(^|&)uploadId=/.test(q))
      return (
        {
          PUT: 's3:UploadPart',
          POST: 's3:CompleteMultipartUpload',
          DELETE: 's3:AbortMultipartUpload',
          GET: 's3:ListParts',
        }[method] ?? 's3:Multipart'
      );
    if (method === 'POST') return 's3:CreateMultipartUpload';
    return (
      { GET: 's3:GetObject', HEAD: 's3:HeadObject', PUT: 's3:PutObject', DELETE: 's3:DeleteObject' }[method] ?? 's3'
    );
  }
  if (route.startsWith('/storage/v1/upload/resumable')) return `resumable:${method.toLowerCase()}`;
  if (route.startsWith('/storage/v1/render/image')) return 'render';
  if (route.startsWith('/storage/v1/bucket')) return method === 'GET' ? 'bucket.read' : 'bucket.write';
  const m = /^\/storage\/v1\/object\/([a-z-]+)/.exec(route)?.[1];
  if (route === '/storage/v1/object/:bucket/*' || route === '/storage/v1/object/authenticated/:bucket/*')
    return { GET: 'download', HEAD: 'head', POST: 'upload', PUT: 'upload', DELETE: 'delete' }[method] ?? method;
  if (m === 'public' || m === 'sign') return method === 'POST' ? 'sign' : 'download';
  if (m === 'upload') return method === 'POST' ? 'sign_upload' : 'upload';
  if (route === '/storage/v1/object/:bucket') return 'delete';
  return m ?? method.toLowerCase();
}

/**
 * Whether a read came from a cache. Image renders say so themselves (x-transform-cache: hit or
 * miss). A 304 means the client's copy was still good. Any other successful download was served
 * from storage itself: a miss for a CDN in front of BautaBase, which is what "cache misses" counts.
 */
export function cacheOf(operation: string, status: number, transform?: string): string | null {
  if (transform === 'hit' || transform === 'miss') return transform;
  if (status === 304) return 'revalidated';
  if (
    (operation === 'download' || operation === 's3:GetObject' || operation === 'render') &&
    (status === 200 || status === 206)
  )
    return 'miss';
  return null;
}

/** Bucket and object name from the request, when the URL names them. */
export function targetOf(route: string, params: unknown, url: string): { bucket: string | null; name: string | null } {
  const p = (params ?? {}) as Record<string, string>;
  if (p.bucket) return { bucket: p.bucket, name: p['*'] || null };
  if (route.startsWith('/storage/v1/s3')) {
    const path = decodeURIComponent(url.split('?')[0].replace(/^\/storage\/v1\/s3\/?/, '')).replace(
      /^([^/]+)\/$/,
      '$1',
    );
    const i = path.indexOf('/');
    return i < 0 ? { bucket: path || null, name: null } : { bucket: path.slice(0, i), name: path.slice(i + 1) };
  }
  if (route.startsWith('/storage/v1/bucket/') && p.id) return { bucket: p.id, name: null };
  return { bucket: null, name: null };
}

export class StorageLog {
  private buffer: Entry[] = [];
  private timer?: NodeJS.Timeout;
  private maintenance?: NodeJS.Timeout;
  private flushing?: Promise<void>;
  /** Set by the server: with several servers, only the leader runs the hourly clean-up (src/coordination.ts). */
  runsHere: () => boolean = () => true;

  constructor(
    private db: Database,
    /** Read on each clean-up: STORAGE_LOG_RETENTION_DAYS applies without a restart. */
    private retentionDaysOf: () => number,
    private warn: (m: string) => void,
  ) {}

  start() {
    this.timer = setInterval(() => void this.flush(), 2000);
    this.timer.unref();
    // Hourly: drop old rows and take today's usage snapshot.
    const tick = () =>
      void (this.runsHere() ? this.housekeeping() : Promise.resolve()).catch((e) =>
        this.warn(`storage log housekeeping: ${e.message}`),
      );
    this.maintenance = setInterval(tick, 3600_000);
    this.maintenance.unref();
    setTimeout(tick, 5000).unref();
  }

  async stop() {
    clearInterval(this.timer);
    clearInterval(this.maintenance);
    await this.flush();
  }

  /** onResponse hook body. */
  record(req: FastifyRequest, reply: FastifyReply) {
    const route = req.routeOptions.url;
    if (!route || !route.startsWith('/storage/v1')) return;
    const { bucket, name } = targetOf(route, req.params, req.url);
    const claims = req.callerClaims;
    const len = (v: unknown) => {
      const n = Number(Array.isArray(v) ? v[0] : v);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    const uid = claims?.sub && /^[0-9a-f-]{36}$/.test(claims.sub) ? claims.sub : null;
    const operation = operationOf(req.method, route, req.url);
    this.buffer.push({
      at: new Date(),
      request_id: req.id,
      method: req.method,
      operation,
      bucket_id: bucket?.slice(0, 63) ?? null,
      name: name?.slice(0, 1024) ?? null,
      status: reply.statusCode,
      bytes_in: len(req.headers['x-amz-decoded-content-length'] ?? req.headers['content-length']),
      bytes_out: req.method === 'HEAD' ? 0 : len(reply.getHeader('content-length')),
      duration_ms: Math.round(reply.elapsedTime),
      role: claims?.role ?? null,
      user_id: uid,
      ip: req.ip ?? null,
      user_agent: String(req.headers['user-agent'] ?? '').slice(0, 300) || null,
      cache: cacheOf(operation, reply.statusCode, reply.getHeader('x-transform-cache') as string | undefined),
    });
    if (this.buffer.length >= 500) void this.flush();
  }

  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (!this.buffer.length) return;
    const rows = this.buffer;
    this.buffer = [];
    this.flushing = (async () => {
      try {
        const cols = Object.keys(rows[0]) as (keyof Entry)[];
        await this.db.query(
          `INSERT INTO storage.access_log (${cols.join(', ')})
           SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(at timestamptz, request_id text, method text, operation text,
             bucket_id text, name text, status int, bytes_in bigint, bytes_out bigint, duration_ms int, role text,
             user_id uuid, ip inet, user_agent text, cache text)`,
          [JSON.stringify(rows)],
        );
      } catch (e) {
        this.warn(`storage access log: ${rows.length} entries not written: ${(e as Error).message}`);
      } finally {
        this.flushing = undefined;
      }
    })();
    return this.flushing;
  }

  async housekeeping() {
    await this.db.query(`DELETE FROM storage.access_log WHERE at < now() - make_interval(days => $1)`, [
      this.retentionDaysOf(),
    ]);
    await snapshotUsage(this.db);
  }
}

/** Record today's size of every bucket (idempotent). */
export async function snapshotUsage(db: Database) {
  await db.query(
    `INSERT INTO storage.usage_daily (day, bucket_id, objects, bytes, versions_bytes)
     SELECT current_date, b.id, coalesce(s.objects, 0), coalesce(s.bytes, 0), coalesce(s.versions_bytes, 0)
       FROM storage.buckets b LEFT JOIN storage.bucket_stats s ON s.bucket_id = b.id
     ON CONFLICT (day, bucket_id) DO UPDATE SET objects = EXCLUDED.objects, bytes = EXCLUDED.bytes,
       versions_bytes = EXCLUDED.versions_bytes`,
  );
}

/** Analytics for the dashboard: traffic per day, top buckets, statuses, cache, growth, quotas. */
export async function storageAnalytics(db: Database, days: number, bucket?: string) {
  const b = bucket ?? null;
  const q = async (sql: string, vals: unknown[] = []) => (await db.query(sql, vals)).rows;
  const [traffic, buckets, statuses, operations, cache, growth, usage, topUsers] = await Promise.all([
    q(
      `SELECT date_trunc('day', at)::date AS day, count(*)::int AS requests,
              coalesce(sum(bytes_in), 0)::bigint AS bytes_in, coalesce(sum(bytes_out), 0)::bigint AS bytes_out,
              count(*) FILTER (WHERE status >= 400)::int AS errors
         FROM storage.access_log WHERE at > now() - make_interval(days => $1) AND ($2::text IS NULL OR bucket_id = $2)
        GROUP BY 1 ORDER BY 1`,
      [days, b],
    ),
    q(
      `SELECT bucket_id, count(*)::int AS requests, coalesce(sum(bytes_out), 0)::bigint AS bytes_out,
              coalesce(sum(bytes_in), 0)::bigint AS bytes_in
         FROM storage.access_log WHERE at > now() - make_interval(days => $1) AND bucket_id IS NOT NULL
          AND ($2::text IS NULL OR bucket_id = $2)
        GROUP BY 1 ORDER BY 3 DESC, 2 DESC LIMIT 10`,
      [days, b],
    ),
    q(
      `SELECT (status / 100) || 'xx' AS class, count(*)::int AS requests FROM storage.access_log
        WHERE at > now() - make_interval(days => $1) AND ($2::text IS NULL OR bucket_id = $2) GROUP BY 1 ORDER BY 1`,
      [days, b],
    ),
    q(
      `SELECT operation, count(*)::int AS requests, round(avg(duration_ms))::int AS avg_ms,
              percentile_disc(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95_ms
         FROM storage.access_log WHERE at > now() - make_interval(days => $1) AND ($2::text IS NULL OR bucket_id = $2)
        GROUP BY 1 ORDER BY 2 DESC LIMIT 20`,
      [days, b],
    ),
    q(
      `SELECT count(*) FILTER (WHERE cache IN ('hit', 'revalidated'))::int AS hits,
              count(*) FILTER (WHERE cache IS NOT NULL OR operation IN ('download', 'render'))::int AS cacheable
         FROM storage.access_log WHERE at > now() - make_interval(days => $1) AND ($2::text IS NULL OR bucket_id = $2)
          AND method IN ('GET', 'HEAD')`,
      [days, b],
    ),
    q(
      `SELECT day, sum(objects)::bigint AS objects, sum(bytes)::bigint AS bytes, sum(versions_bytes)::bigint AS versions_bytes
         FROM storage.usage_daily WHERE day > current_date - $1::int AND ($2::text IS NULL OR bucket_id = $2)
        GROUP BY 1 ORDER BY 1`,
      [days, b],
    ),
    q(
      `SELECT b.id AS bucket_id, coalesce(s.objects, 0)::bigint AS objects, coalesce(s.bytes, 0)::bigint AS bytes,
              coalesce(s.versions, 0)::bigint AS versions, coalesce(s.versions_bytes, 0)::bigint AS versions_bytes,
              b.quota_bytes, b.quota_objects, b.user_quota_bytes
         FROM storage.buckets b LEFT JOIN storage.bucket_stats s ON s.bucket_id = b.id
        WHERE ($1::text IS NULL OR b.id = $1) ORDER BY 3 DESC`,
      [b],
    ),
    q(
      `SELECT o.bucket_id, o.owner, u.email, count(*)::int AS objects, sum(o.size)::bigint AS bytes, b.user_quota_bytes
         FROM storage.objects o JOIN storage.buckets b ON b.id = o.bucket_id LEFT JOIN auth.users u ON u.id = o.owner
        WHERE o.owner IS NOT NULL AND ($1::text IS NULL OR o.bucket_id = $1)
        GROUP BY 1, 2, 3, 6 ORDER BY 5 DESC LIMIT 20`,
      [b],
    ),
  ]);
  const c = cache[0] as { hits: number; cacheable: number };
  return {
    days,
    bucket: b,
    traffic,
    top_buckets: buckets,
    statuses,
    operations,
    cache: { hits: c.hits, cacheable: c.cacheable, hit_rate: c.cacheable ? c.hits / c.cacheable : null },
    growth,
    usage,
    top_users: topUsers,
  };
}

/** Search the request log. */
export async function searchLog(
  db: Database,
  f: {
    bucket?: string;
    name?: string;
    operation?: string;
    status?: string;
    user_id?: string;
    ip?: string;
    request_id?: string;
    since?: string;
    until?: string;
    limit?: number;
    before_id?: number;
  },
) {
  const where: string[] = [];
  const vals: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    vals.push(v);
    where.push(sql.replace('?', `$${vals.length}`));
  };
  if (f.bucket) add('bucket_id = ?', f.bucket);
  if (f.name) add(`name ILIKE ?`, `%${f.name.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  if (f.operation) add('operation = ?', f.operation);
  if (f.status && /^[1-5]xx$/.test(f.status)) add('status / 100 = ?', Number(f.status[0]));
  else if (f.status && /^\d{3}$/.test(f.status)) add('status = ?', Number(f.status));
  if (f.user_id && /^[0-9a-f-]{36}$/.test(f.user_id)) add('user_id = ?', f.user_id);
  if (f.ip) add('host(ip) = ?', f.ip);
  if (f.request_id) add('request_id = ?', f.request_id);
  if (f.since && Number.isFinite(Date.parse(f.since))) add('at >= ?', f.since);
  if (f.until && Number.isFinite(Date.parse(f.until))) add('at < ?', f.until);
  if (f.before_id) add('id < ?', f.before_id);
  const limit = Math.min(Math.max(f.limit ?? 100, 1), 1000);
  return (
    await db.query(
      `SELECT id, at, request_id, method, operation, bucket_id, name, status, bytes_in, bytes_out, duration_ms, role,
              user_id, host(ip) AS ip, user_agent, cache
         FROM storage.access_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ${limit}`,
      vals,
    )
  ).rows;
}
