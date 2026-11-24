import { createHmac, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ident } from '../db/index.js';
import { ApiError } from '../rest/query.js';

// ---------------------------------------------------------------------------- SSRF guard

/** Address ranges a webhook must never reach (internal networks, cloud metadata, etc.). */
const BLOCKED = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, incl. cloud metadata 169.254.169.254
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4],
] as const) {
  BLOCKED.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
  ['64:ff9b::', 96], // NAT64 can map to internal IPv4
] as const) {
  BLOCKED.addSubnet(net, prefix, 'ipv6');
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  if (family === 4) return BLOCKED.check(address, 'ipv4');
  // IPv4-mapped IPv6, dotted (::ffff:10.0.0.1) or hex (::ffff:a00:1), is judged as the IPv4 it maps to.
  // (Not via a BlockList ::ffff:0:0/96 rule: Node's BlockList would then match every IPv4 address.)
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1).toLowerCase();
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return BLOCKED.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, 'ipv4');
  }
  return BLOCKED.check(address, 'ipv6');
}

/**
 * DNS lookup used for the actual connection: every resolved address is
 * checked, so a hostname can't be pointed at an internal IP after validation
 * (DNS rebinding).
 */
export function guardedLookup(allowPrivate: boolean): LookupFunction {
  return (hostname, options, callback) => {
    lookup(hostname, { all: true })
      .then((addrs) => {
        const bad = addrs.find((a) => isBlockedAddress(a.address));
        if (bad && !allowPrivate) {
          throw Object.assign(new Error(`blocked: ${hostname} resolves to private address ${bad.address}`), {
            code: 'EBLOCKED',
          });
        }
        const pick = addrs[0];
        if ((options as { all?: boolean }).all) callback(null, addrs);
        else callback(null, pick.address, pick.family);
      })
      .catch((e) => callback(e as NodeJS.ErrnoException, '', 0));
  };
}

export function validateWebhookUrl(raw: unknown, allowPrivate: boolean, production: boolean): string {
  let url: URL;
  try {
    url = new URL(String(raw));
  } catch {
    throw new ApiError(400, 'url must be a valid URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ApiError(400, 'url must be http(s)');
  if (production && url.protocol !== 'https:' && !allowPrivate) throw new ApiError(400, 'url must use https');
  if (url.username || url.password) throw new ApiError(400, 'Put credentials in headers, not the URL');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (
    !allowPrivate &&
    (host === 'localhost' || host.endsWith('.localhost') || (isIP(host) && isBlockedAddress(host)))
  ) {
    throw new ApiError(400, 'url points to a private or internal address', 'ssrf_blocked');
  }
  return url.toString();
}

// ---------------------------------------------------------------------------- delivery

const MAX_ATTEMPTS = 8;
const BATCH = 20;
const TIMEOUT_MS = 10_000;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const RESERVED_HEADERS = new Set(['host', 'content-length', 'content-type', 'connection', 'transfer-encoding']);

/** Signature receivers verify: HMAC-SHA256 over "<timestamp>.<body>". */
export function signPayload(secret: string, timestamp: number, body: string) {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

function post(
  url: string,
  body: string,
  headers: Record<string, string>,
  allowPrivate: boolean,
): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      u,
      {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        lookup: guardedLookup(allowPrivate),
        timeout: TIMEOUT_MS,
      },
      (res) => {
        let read = 0;
        res.on('data', (d: Buffer) => {
          read += d.length;
          if (read > 64 * 1024) res.destroy(); // don't let a receiver stream unbounded data at us
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * Delivers queued webhook events. Several instances can run workers: rows are
 * claimed with FOR UPDATE SKIP LOCKED and leased, so each event goes out once
 * per attempt. Failures retry with exponential backoff, then are dead-lettered.
 */
export class WebhookWorker {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private ctx: Ctx,
    private allowPrivate: boolean,
  ) {}

  start(intervalMs = 1000) {
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const { rows } = await this.ctx.db.query(
        `UPDATE stopalava.webhook_deliveries d
            SET attempts = attempts + 1, next_attempt_at = now() + interval '2 minutes'
          WHERE d.id IN (
                SELECT id FROM stopalava.webhook_deliveries
                 WHERE status = 'pending' AND next_attempt_at <= now()
                 ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
        RETURNING d.id, d.event, d.attempts, d.webhook_id,
                  (SELECT row_to_json(w) FROM stopalava.webhooks w WHERE w.id = d.webhook_id) AS hook`,
        [BATCH],
      );
      await Promise.all(rows.map((r) => this.deliver(r)));
      return rows.length;
    } catch (e) {
      this.ctx.log.warn({ err: e }, 'webhook worker tick failed');
      return 0;
    } finally {
      this.running = false;
    }
  }

  private async deliver(row: { id: string; event: Record<string, unknown>; attempts: number; hook: any }) {
    const hook = row.hook;
    const timestamp = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ ...row.event, webhook: hook.name, delivery_id: Number(row.id), timestamp });
    let status = 0;
    let error: string | null = null;
    const started = performance.now();
    try {
      // Re-check at delivery: URLs with a literal IP never go through the DNS guard.
      try {
        validateWebhookUrl(hook.url, this.allowPrivate, false);
      } catch (e) {
        throw new Error(`blocked: ${(e as Error).message}`);
      }
      ({ status } = await post(
        hook.url,
        body,
        {
          ...hook.headers,
          'user-agent': 'Stopalava-Webhooks/1',
          'x-stopalava-webhook': hook.name,
          'x-stopalava-delivery': String(row.id),
          'x-stopalava-signature': `t=${timestamp},v1=${signPayload(hook.secret, timestamp, body)}`,
        },
        this.allowPrivate,
      ));
      if (status < 200 || status >= 300) error = `HTTP ${status}`;
    } catch (e) {
      error = (e as Error).message.slice(0, 500);
    }

    const ms = Math.round(performance.now() - started);
    const dead = !!error && row.attempts >= MAX_ATTEMPTS;
    this.ctx.telemetry?.log({
      service: 'webhooks',
      level: error ? (dead ? 'error' : 'warn') : 'info',
      event: error ? (dead ? 'webhook.dead' : 'webhook.failed') : 'webhook.delivered',
      status: status || null,
      duration_ms: ms,
      message: error ? `${hook.name}: ${error}` : `${hook.name}: delivered`,
      data: { webhook: hook.name, delivery_id: Number(row.id), attempt: row.attempts, host: safeHost(hook.url) },
    });
    if (!error) {
      await this.ctx.db.query(
        `UPDATE stopalava.webhook_deliveries SET status = 'delivered', delivered_at = now(), last_status = $2, last_error = NULL,
                last_duration_ms = $3
          WHERE id = $1`,
        [row.id, status, ms],
      );
      return;
    }
    // 10s, 20s, 40s ... capped at 1 hour.
    const delay = Math.min(3600, 10 * 2 ** (row.attempts - 1));
    await this.ctx.db.query(
      `UPDATE stopalava.webhook_deliveries
          SET status = $2, last_status = $3, last_error = $4, next_attempt_at = now() + make_interval(secs => $5),
              last_duration_ms = $6
        WHERE id = $1`,
      [row.id, dead ? 'dead' : 'pending', status || null, error, delay, ms],
    );
    if (/^blocked:/.test(error)) {
      this.ctx.sentinel.record({
        ip: '-',
        kind: 'webhook_ssrf_blocked',
        category: 'ssrf',
        severity: 4,
        detail: { webhook: hook.name, error },
      });
    }
  }
}

const safeHost = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------- admin API

const EVENTS = ['INSERT', 'UPDATE', 'DELETE'];
const triggerName = (id: string) => `stopalava_webhook_${id.replace(/-/g, '').slice(0, 16)}`;

export function webhookRoutes(app: FastifyInstance, ctx: Ctx, allowPrivate: boolean) {
  const { db, schema, cfg } = ctx;
  const production = cfg.env === 'production';

  const publicHook = (h: Record<string, unknown>) => ({ ...h, secret: undefined });

  async function syncTrigger(h: {
    id: string;
    table_schema: string;
    table_name: string;
    events: string[];
    enabled: boolean;
  }) {
    const table = `${ident(h.table_schema)}.${ident(h.table_name)}`;
    await db.query(`DROP TRIGGER IF EXISTS ${ident(triggerName(h.id))} ON ${table}`);
    if (h.enabled) {
      await db.query(
        `CREATE TRIGGER ${ident(triggerName(h.id))} AFTER ${h.events.join(' OR ')} ON ${table}
         FOR EACH ROW EXECUTE FUNCTION stopalava.enqueue_webhook('${h.id}')`,
      );
    }
  }

  function parseEvents(v: unknown): string[] {
    const events = Array.isArray(v) ? [...new Set(v.map((e) => String(e).toUpperCase()))] : [];
    if (!events.length || events.some((e) => !EVENTS.includes(e))) {
      throw new ApiError(400, 'events must be a non-empty subset of INSERT, UPDATE, DELETE');
    }
    return events;
  }

  function parseHeaders(v: unknown): Record<string, string> {
    if (v === undefined || v === null) return {};
    if (typeof v !== 'object' || Array.isArray(v)) throw new ApiError(400, 'headers must be an object');
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v)) {
      if (!HEADER_NAME.test(k) || RESERVED_HEADERS.has(k.toLowerCase()) || k.toLowerCase().startsWith('x-stopalava')) {
        throw new ApiError(400, `Header "${k}" is not allowed`);
      }
      if (typeof val !== 'string' || /[\r\n]/.test(val) || val.length > 1000)
        throw new ApiError(400, `Invalid value for header "${k}"`);
      out[k] = val;
    }
    return out;
  }

  app.post('/webhooks/v1/hooks', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const table = await schema.table(String(b.table ?? ''));
    if (!table || table.kind !== 'table') throw new ApiError(400, `Unknown table "${String(b.table)}"`);
    const url = validateWebhookUrl(b.url, allowPrivate, production);
    const secret = randomBytes(32).toString('base64url');
    const { rows } = await db
      .query(
        `INSERT INTO stopalava.webhooks (name, table_schema, table_name, events, url, secret, headers)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [String(b.name ?? ''), table.schema, table.name, parseEvents(b.events), url, secret, parseHeaders(b.headers)],
      )
      .catch((e) => {
        if (e.code === '23505') throw new ApiError(409, 'A webhook with this name already exists', 'duplicate');
        if (e.code === '23514') throw new ApiError(400, 'name must match ^[a-z0-9][a-z0-9_-]{0,62}$');
        throw e;
      });
    await syncTrigger(rows[0]);
    await audit(ctx, req, admin, 'webhook.create', rows[0].id, { name: rows[0].name, table: table.name, url });
    // The signing secret is shown once; rotate it if lost.
    return rows[0];
  });

  app.get('/webhooks/v1/hooks', async (req) => {
    await requireService(ctx, req);
    const { rows } = await db.query(`SELECT * FROM stopalava.webhooks ORDER BY created_at`);
    return rows.map(publicHook);
  });

  app.get('/webhooks/v1/hooks/:id', async (req) => {
    await requireService(ctx, req);
    const { rows } = await db.query(`SELECT * FROM stopalava.webhooks WHERE id::text = $1`, [
      (req.params as { id: string }).id,
    ]);
    if (!rows[0]) throw new ApiError(404, 'Webhook not found');
    const stats = await db.query(
      `SELECT status, count(*)::int AS n FROM stopalava.webhook_deliveries WHERE webhook_id = $1 GROUP BY status`,
      [rows[0].id],
    );
    return { ...publicHook(rows[0]), deliveries: Object.fromEntries(stats.rows.map((r) => [r.status, r.n])) };
  });

  app.patch('/webhooks/v1/hooks/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as Record<string, unknown>;
    const sets: string[] = [];
    const vals: unknown[] = [id];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (b.url !== undefined) set('url', validateWebhookUrl(b.url, allowPrivate, production));
    if (b.events !== undefined) set('events', parseEvents(b.events));
    if (b.headers !== undefined) set('headers', parseHeaders(b.headers));
    if (b.enabled !== undefined) set('enabled', b.enabled === true);
    if (!sets.length) throw new ApiError(400, 'Nothing to update');
    const { rows } = await db.query(
      `UPDATE stopalava.webhooks SET ${sets.join(', ')}, updated_at = now() WHERE id::text = $1 RETURNING *`,
      vals,
    );
    if (!rows[0]) throw new ApiError(404, 'Webhook not found');
    await syncTrigger(rows[0]);
    await audit(ctx, req, admin, 'webhook.update', id, { fields: Object.keys(b) });
    return publicHook(rows[0]);
  });

  app.post('/webhooks/v1/hooks/:id/rotate-secret', async (req) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const secret = randomBytes(32).toString('base64url');
    const r = await db.query(`UPDATE stopalava.webhooks SET secret = $2, updated_at = now() WHERE id::text = $1`, [
      id,
      secret,
    ]);
    if (!r.rowCount) throw new ApiError(404, 'Webhook not found');
    await audit(ctx, req, admin, 'webhook.rotate_secret', id);
    return { secret };
  });

  app.delete('/webhooks/v1/hooks/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const { rows } = await db.query(`DELETE FROM stopalava.webhooks WHERE id::text = $1 RETURNING *`, [id]);
    if (!rows[0]) throw new ApiError(404, 'Webhook not found');
    await syncTrigger({ ...rows[0], enabled: false });
    await audit(ctx, req, admin, 'webhook.delete', id, { name: rows[0].name });
    return reply.code(204).send();
  });

  app.get('/webhooks/v1/hooks/:id/deliveries', async (req) => {
    await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const q = req.query as Record<string, string>;
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 500);
    const { rows } = await db.query(
      `SELECT * FROM stopalava.webhook_deliveries WHERE webhook_id::text = $1 AND ($2::text IS NULL OR status = $2)
        ORDER BY id DESC LIMIT $3`,
      [id, q.status ?? null, limit],
    );
    return rows;
  });

  app.post('/webhooks/v1/deliveries/:id/retry', async (req) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const r = await db.query(
      `UPDATE stopalava.webhook_deliveries SET status = 'pending', next_attempt_at = now(), attempts = 0
        WHERE id::text = $1 AND status <> 'delivered' RETURNING id`,
      [id],
    );
    if (!r.rowCount) throw new ApiError(404, 'No retryable delivery with that id');
    await audit(ctx, req, admin, 'webhook.retry', id);
    return { retried: Number(id) };
  });
}
