import { createHmac, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { SecretBox } from '../auth/mfa.js';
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

const BATCH = 20;
/** Replays touch at most this many deliveries per call. */
const REPLAY_LIMIT = 1000;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const RESERVED_HEADERS = new Set(['host', 'content-length', 'content-type', 'connection', 'transfer-encoding']);

/** Signature receivers verify: HMAC-SHA256 over "<timestamp>.<body>". */
export function signPayload(secret: string, timestamp: number, body: string) {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

/** What a webhook looks like to the worker (a row of bauta.webhooks). */
export interface HookRow {
  id: string;
  name: string;
  url: string;
  /** The signing secret, opened (see openHook): the row itself holds it sealed in secret_enc. */
  secret: string;
  headers: Record<string, string>;
  max_attempts: number;
  backoff_seconds: number;
  max_backoff_seconds: number;
  timeout_ms: number;
}

/** Seals and opens webhook signing secrets (bauta.webhooks.secret_enc). */
export const webhookSecretBox = (ctx: Ctx) => new SecretBox(ctx.cfg.jwtSecret, 'webhook-signing-secret');

/** A row of bauta.webhooks with its signing secret opened (rows from before 0076 hold it plain). */
export function openHook<T extends Record<string, any>>(box: SecretBox, row: T): T & { secret: string } {
  const secret = row.secret_enc ? box.open(row.secret_enc).toString('utf8') : String(row.secret ?? '');
  return { ...row, secret };
}

/** Seals signing secrets still stored in plain text (webhooks made before 0076), then clears them. */
export async function sealPlainWebhookSecrets(ctx: Ctx): Promise<number> {
  const box = webhookSecretBox(ctx);
  const { rows } = await ctx.db.query<{ id: string; secret: string }>(
    `SELECT id, secret FROM bauta.webhooks WHERE secret_enc IS NULL AND secret IS NOT NULL`,
  );
  for (const r of rows)
    await ctx.db.query(
      `UPDATE bauta.webhooks SET secret_enc = $2, secret = NULL WHERE id = $1 AND secret_enc IS NULL AND secret = $3`,
      [r.id, box.seal(Buffer.from(r.secret)), r.secret],
    );
  return rows.length;
}

/**
 * The exact request a delivery sends: body and headers. Shared by the worker, the payload preview
 * and test events, so what you preview is what receivers get.
 */
export function deliveryRequest(
  hook: HookRow,
  event: Record<string, unknown>,
  deliveryId: number,
  timestamp: number,
  opts: { replay?: number; test?: boolean } = {},
) {
  const body = JSON.stringify({
    ...event,
    webhook: hook.name,
    delivery_id: deliveryId,
    timestamp,
    ...(opts.test && { test: true }),
  });
  const headers: Record<string, string> = {
    ...hook.headers,
    'user-agent': 'Bauta-Webhooks/1',
    'x-bauta-webhook': hook.name,
    'x-bauta-delivery': String(deliveryId),
    // Stable across retries and replays of the same delivery: receivers dedupe on it.
    'x-bauta-idempotency-key': `${hook.id}:${deliveryId}`,
    'x-bauta-signature': `t=${timestamp},v1=${signPayload(hook.secret, timestamp, body)}`,
  };
  if (opts.replay) headers['x-bauta-replay'] = String(opts.replay);
  if (opts.test) headers['x-bauta-test'] = '1';
  return { body, headers };
}

/** Delay before the next attempt: exponential from the webhook's base, capped by its maximum. */
export function retryDelay(hook: Pick<HookRow, 'backoff_seconds' | 'max_backoff_seconds'>, attempt: number) {
  return Math.min(hook.max_backoff_seconds, hook.backoff_seconds * 2 ** Math.max(0, attempt - 1));
}

export function post(
  url: string,
  body: string,
  headers: Record<string, string>,
  allowPrivate: boolean,
  timeoutMs: number,
): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    // Settle exactly once, whatever the socket does; and never wait longer than `timeoutMs` in all
    // (the socket timeout alone only measures idle time, so a trickling receiver could hold a
    // delivery past its lease and have it sent twice).
    let settled = false;
    const done = (err: Error | null, status = 0) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (err) reject(err);
      else resolve({ status });
    };
    const deadline = setTimeout(() => {
      req.destroy(new Error('timeout'));
      done(new Error('timeout'));
    }, timeoutMs);
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      u,
      {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        lookup: guardedLookup(allowPrivate),
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        let read = 0;
        res.on('data', (d: Buffer) => {
          read += d.length;
          // The status is all we need: stop reading a receiver that streams a large body at us.
          if (read > 64 * 1024) {
            done(null, status);
            res.destroy();
          }
        });
        res.on('end', () => done(null, status));
        res.on('error', (e) => done(e));
        res.on('close', () => done(res.complete ? null : new Error('connection closed early'), status));
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => done(e));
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

  private box: SecretBox;

  constructor(
    private ctx: Ctx,
    private allowPrivate: boolean,
  ) {
    this.box = webhookSecretBox(ctx);
  }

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
        `UPDATE bauta.webhook_deliveries d
            SET attempts = attempts + 1, next_attempt_at = now() + interval '2 minutes'
          WHERE d.id IN (
                SELECT id FROM bauta.webhook_deliveries
                 WHERE status = 'pending' AND next_attempt_at <= now()
                 ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
        RETURNING d.id, d.event, d.attempts, d.replays, d.webhook_id, d.traceparent,
                  (SELECT row_to_json(w) FROM bauta.webhooks w WHERE w.id = d.webhook_id) AS hook`,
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

  private async deliver(row: {
    id: string;
    event: Record<string, unknown>;
    attempts: number;
    replays: number;
    hook: HookRow;
    traceparent?: string | null;
  }) {
    let hook: HookRow;
    try {
      hook = openHook(this.box, row.hook);
    } catch (e) {
      // A secret that won't open (the JWT secret was replaced without its previous value): retry later.
      this.ctx.log.warn({ err: e, webhook: row.hook.name }, 'webhook signing secret could not be opened');
      return;
    }
    const timestamp = Math.floor(Date.now() / 1000);
    const { body, headers } = deliveryRequest(hook, row.event, Number(row.id), timestamp, { replay: row.replays });
    // The delivery continues the trace of the request whose change queued it (M3.4): its own span,
    // whose parent is that request's span.
    const tp = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0([01])$/.exec(row.traceparent ?? '');
    const spanId = randomBytes(8).toString('hex');
    if (tp) headers.traceparent = `00-${tp[1]}-${spanId}-0${tp[3]}`;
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
      ({ status } = await post(hook.url, body, headers, this.allowPrivate, hook.timeout_ms));
      if (status < 200 || status >= 300) error = `HTTP ${status}`;
    } catch (e) {
      error = (e as Error).message.slice(0, 500);
    }

    const ms = Math.round(performance.now() - started);
    const dead = !!error && row.attempts >= hook.max_attempts;
    // Stored like the request's own spans: when it was sampled, or when the delivery failed.
    if (tp && (tp[3] === '1' || error))
      this.ctx.telemetry?.addDetachedSpan(tp[1], {
        span_id: spanId,
        parent_id: tp[2],
        name: `webhook ${hook.name}`,
        service: 'webhooks',
        start: started,
        duration_ms: ms,
        status: error ? 'error' : 'ok',
        attrs: { delivery_id: Number(row.id), attempt: row.attempts, status, host: safeHost(hook.url) },
      });
    this.ctx.telemetry?.log({
      ...(tp ? { trace_id: tp[1] } : {}),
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
        `UPDATE bauta.webhook_deliveries SET status = 'delivered', delivered_at = now(), last_status = $2, last_error = NULL,
                last_duration_ms = $3
          WHERE id = $1 AND attempts = $4`,
        [row.id, status, ms, row.attempts],
      );
      return;
    }
    // By default 10s, 20s, 40s ... capped at 1 hour; each webhook can set its own policy.
    const delay = retryDelay(hook, row.attempts);
    await this.ctx.db.query(
      `UPDATE bauta.webhook_deliveries
          SET status = $2, last_status = $3, last_error = $4, next_attempt_at = now() + make_interval(secs => $5),
              last_duration_ms = $6
        WHERE id = $1 AND attempts = $7 AND status = 'pending'`,
      // Only while this attempt still holds the lease (attempts is bumped when a row is claimed).
      [row.id, dead ? 'dead' : 'pending', status || null, error, delay, ms, row.attempts],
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
const triggerName = (id: string) => `bauta_webhook_${id.replace(/-/g, '').slice(0, 16)}`;

export function webhookRoutes(app: FastifyInstance, ctx: Ctx, allowPrivate: boolean) {
  const { db, schema, cfg } = ctx;
  const production = cfg.env === 'production';

  const box = webhookSecretBox(ctx);
  const publicHook = (h: Record<string, unknown>) => ({ ...h, secret: undefined, secret_enc: undefined });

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
         FOR EACH ROW EXECUTE FUNCTION bauta.enqueue_webhook('${h.id}')`,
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
      if (!HEADER_NAME.test(k) || RESERVED_HEADERS.has(k.toLowerCase()) || k.toLowerCase().startsWith('x-bauta')) {
        throw new ApiError(400, `Header "${k}" is not allowed`);
      }
      if (typeof val !== 'string' || /[\r\n]/.test(val) || val.length > 1000)
        throw new ApiError(400, `Invalid value for header "${k}"`);
      out[k] = val;
    }
    return out;
  }

  /** Retry policy fields from a request body, validated; only the ones given. */
  function parsePolicy(b: Record<string, unknown>) {
    const out: Record<string, number> = {};
    const limits: Record<string, [number, number]> = {
      max_attempts: [1, 20],
      backoff_seconds: [1, 3600],
      max_backoff_seconds: [1, 86400],
      timeout_ms: [1000, 30000],
    };
    for (const [k, [min, max]] of Object.entries(limits)) {
      if (b[k] === undefined) continue;
      const v = Number(b[k]);
      if (!Number.isInteger(v) || v < min || v > max)
        throw new ApiError(400, `${k} must be a whole number from ${min} to ${max}`);
      out[k] = v;
    }
    return out;
  }

  async function hookById(id: string): Promise<HookRow & Record<string, any>> {
    const { rows } = await db.query(`SELECT * FROM bauta.webhooks WHERE id::text = $1`, [id]);
    if (!rows[0]) throw new ApiError(404, 'Webhook not found');
    return openHook(box, rows[0]);
  }

  /** A realistic event for previews and tests: the table's newest row if it has one, else nulls. */
  async function sampleEvent(tableSchema: string, tableName: string, type: string) {
    const t = await schema.table(tableName);
    let record: Record<string, unknown> | null = null;
    try {
      const r = await db.query(`SELECT to_jsonb(t) AS r FROM ${ident(tableSchema)}.${ident(tableName)} t LIMIT 1`);
      record = r.rows[0]?.r ?? null;
    } catch {
      // the table may be unreadable or gone; fall back to the columns
    }
    if (!record) record = Object.fromEntries([...(t?.columns.keys() ?? [])].map((name) => [name, null]));
    return {
      type,
      schema: tableSchema,
      table: tableName,
      record: type === 'DELETE' ? null : record,
      old_record: type === 'INSERT' ? null : record,
    };
  }

  const eventType = (v: unknown, allowed: string[]) => {
    const t = String(v ?? allowed[0]).toUpperCase();
    if (!allowed.includes(t)) throw new ApiError(400, `event must be one of ${allowed.join(', ')}`);
    return t;
  };

  app.post('/webhooks/v1/hooks', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const table = await schema.table(String(b.table ?? ''));
    if (!table || table.kind !== 'table') throw new ApiError(400, `Unknown table "${String(b.table)}"`);
    const url = validateWebhookUrl(b.url, allowPrivate, production);
    const secret = randomBytes(32).toString('base64url');
    const policy = {
      max_attempts: 8,
      backoff_seconds: 10,
      max_backoff_seconds: 3600,
      timeout_ms: 10000,
      ...parsePolicy(b),
    };
    const { rows } = await db
      .query(
        `INSERT INTO bauta.webhooks (name, table_schema, table_name, events, url, secret_enc, headers,
                                         max_attempts, backoff_seconds, max_backoff_seconds, timeout_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
        [
          String(b.name ?? ''),
          table.schema,
          table.name,
          parseEvents(b.events),
          url,
          box.seal(Buffer.from(secret)),
          parseHeaders(b.headers),
          policy.max_attempts,
          policy.backoff_seconds,
          policy.max_backoff_seconds,
          policy.timeout_ms,
        ],
      )
      .catch((e) => {
        if (e.code === '23505') throw new ApiError(409, 'A webhook with this name already exists', 'duplicate');
        if (e.code === '23514') throw new ApiError(400, 'name must match ^[a-z0-9][a-z0-9_-]{0,62}$');
        throw e;
      });
    await syncTrigger(rows[0]);
    await audit(ctx, req, admin, 'webhook.create', rows[0].id, { name: rows[0].name, table: table.name, url });
    // The signing secret is shown once; rotate it if lost.
    return { ...publicHook(rows[0]), secret };
  });

  app.get('/webhooks/v1/hooks', async (req) => {
    await requireService(ctx, req);
    const { rows } = await db.query(`SELECT * FROM bauta.webhooks ORDER BY created_at`);
    return rows.map(publicHook);
  });

  app.get('/webhooks/v1/hooks/:id', async (req) => {
    await requireService(ctx, req);
    const { rows } = await db.query(`SELECT * FROM bauta.webhooks WHERE id::text = $1`, [
      (req.params as { id: string }).id,
    ]);
    if (!rows[0]) throw new ApiError(404, 'Webhook not found');
    const stats = await db.query(
      `SELECT status, count(*)::int AS n FROM bauta.webhook_deliveries WHERE webhook_id = $1 GROUP BY status`,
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
    for (const [k, v] of Object.entries(parsePolicy(b))) set(k, v);
    if (!sets.length) throw new ApiError(400, 'Nothing to update');
    const { rows } = await db.query(
      `UPDATE bauta.webhooks SET ${sets.join(', ')}, updated_at = now() WHERE id::text = $1 RETURNING *`,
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
    const r = await db.query(
      `UPDATE bauta.webhooks SET secret = NULL, secret_enc = $2, updated_at = now() WHERE id::text = $1`,
      [id, box.seal(Buffer.from(secret))],
    );
    if (!r.rowCount) throw new ApiError(404, 'Webhook not found');
    await audit(ctx, req, admin, 'webhook.rotate_secret', id);
    return { secret };
  });

  app.delete('/webhooks/v1/hooks/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const { rows } = await db.query(`DELETE FROM bauta.webhooks WHERE id::text = $1 RETURNING *`, [id]);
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
      `SELECT * FROM bauta.webhook_deliveries WHERE webhook_id::text = $1 AND ($2::text IS NULL OR status = $2)
        ORDER BY id DESC LIMIT $3`,
      [id, q.status ?? null, limit],
    );
    return rows;
  });

  app.post('/webhooks/v1/deliveries/:id/retry', async (req) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const r = await db.query(
      `UPDATE bauta.webhook_deliveries SET status = 'pending', next_attempt_at = now(), attempts = 0
        WHERE id::text = $1 AND status <> 'delivered' RETURNING id`,
      [id],
    );
    if (!r.rowCount) throw new ApiError(404, 'No retryable delivery with that id');
    await audit(ctx, req, admin, 'webhook.retry', id);
    return { retried: Number(id) };
  });

  /**
   * Replay deliveries: by default every dead one of this webhook; or the given ids, statuses or time
   * window. Replaying deliveries that already succeeded repeats their side effects at the receiver,
   * so it needs confirm: true. Replays keep the delivery id and idempotency key and are marked with
   * x-bauta-replay, so receivers that dedupe are safe.
   */
  app.post('/webhooks/v1/hooks/:id/replay', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const hook = await hookById((req.params as { id: string }).id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const statuses = Array.isArray(b.statuses) ? b.statuses.map(String) : ['dead'];
    if (!statuses.length || statuses.some((x) => !['dead', 'pending', 'delivered'].includes(x)))
      throw new ApiError(400, 'statuses must be a subset of dead, pending, delivered');
    const ids = Array.isArray(b.ids) ? b.ids.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0) : null;
    const since = b.since ? new Date(String(b.since)) : null;
    const until = b.until ? new Date(String(b.until)) : null;
    if ((since && isNaN(+since)) || (until && isNaN(+until))) throw new ApiError(400, 'since and until must be dates');
    const where = `webhook_id = $1 AND status = ANY($2) AND ($3::bigint[] IS NULL OR id = ANY($3))
                   AND ($4::timestamptz IS NULL OR created_at >= $4) AND ($5::timestamptz IS NULL OR created_at < $5)`;
    const params = [hook.id, statuses, ids, since, until];
    const counts = await db.query(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE status = 'delivered')::int AS delivered
         FROM bauta.webhook_deliveries WHERE ${where}`,
      params,
    );
    const { n, delivered } = counts.rows[0];
    if (n > REPLAY_LIMIT)
      throw new ApiError(400, `${n} deliveries match; replay at most ${REPLAY_LIMIT} at a time (narrow by time)`);
    if (b.dry_run === true) return { matched: n, already_delivered: delivered, replayed: 0 };
    if (delivered && b.confirm !== true)
      return reply.code(409).send({
        code: 'replay_needs_confirmation',
        message: `${delivered} of these deliveries already succeeded; replaying them repeats their effects at the receiver. Send confirm: true to go ahead.`,
        matched: n,
        already_delivered: delivered,
      });
    const r = await db.query(
      `UPDATE bauta.webhook_deliveries
          SET status = 'pending', attempts = 0, next_attempt_at = now(), replays = replays + 1, replayed_at = now()
        WHERE ${where} RETURNING id`,
      params,
    );
    await audit(ctx, req, admin, 'webhook.replay', hook.id, {
      name: hook.name,
      replayed: r.rowCount,
      already_delivered: delivered,
      statuses,
    });
    return { matched: n, already_delivered: delivered, replayed: r.rowCount ?? 0 };
  });

  /** The exact body and headers a webhook would send, before enabling it or changing its table. */
  async function preview(hook: HookRow, tableSchema: string, tableName: string, type: string) {
    const event = await sampleEvent(tableSchema, tableName, type);
    const { body, headers } = deliveryRequest(hook, event, 0, Math.floor(Date.now() / 1000));
    return {
      method: 'POST',
      url: hook.url,
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.parse(body),
    };
  }

  app.get('/webhooks/v1/hooks/:id/preview', async (req) => {
    await requireService(ctx, req);
    const hook = await hookById((req.params as { id: string }).id);
    const type = eventType((req.query as { event?: string }).event, hook.events as string[]);
    return preview(hook, hook.table_schema, hook.table_name, type);
  });

  /** Preview for a webhook not created yet: the same shape, with a placeholder secret. */
  app.post('/webhooks/v1/preview', async (req) => {
    await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const table = await schema.table(String(b.table ?? ''));
    if (!table || table.kind !== 'table') throw new ApiError(400, `Unknown table "${String(b.table)}"`);
    const draft: HookRow = {
      id: '00000000-0000-0000-0000-000000000000',
      name: String(b.name ?? 'new-webhook'),
      url: b.url ? validateWebhookUrl(b.url, allowPrivate, production) : 'https://example.com/webhook',
      secret: 'signing-secret-shown-when-created',
      headers: parseHeaders(b.headers),
      max_attempts: 8,
      backoff_seconds: 10,
      max_backoff_seconds: 3600,
      timeout_ms: 10000,
    };
    return preview(draft, table.schema, table.name, eventType(b.event, EVENTS));
  });

  /** Send a test event to the endpoint now (not queued, not retried) and report what happened. */
  app.post('/webhooks/v1/hooks/:id/test', async (req) => {
    const admin = await requireService(ctx, req);
    const hook = await hookById((req.params as { id: string }).id);
    const type = eventType((req.body as { event?: string } | undefined)?.event, hook.events as string[]);
    const event = await sampleEvent(hook.table_schema, hook.table_name, type);
    const { body, headers } = deliveryRequest(hook, event, 0, Math.floor(Date.now() / 1000), { test: true });
    const started = performance.now();
    let status: number | null = null;
    let error: string | null = null;
    try {
      validateWebhookUrl(hook.url, allowPrivate, false);
      status = (await post(hook.url, body, headers, allowPrivate, hook.timeout_ms)).status;
      if (status < 200 || status >= 300) error = `HTTP ${status}`;
    } catch (e) {
      error = (e as Error).message.slice(0, 500);
    }
    const duration_ms = Math.round(performance.now() - started);
    await audit(ctx, req, admin, 'webhook.test', hook.id, { name: hook.name, status, error });
    return { ok: !error, status, error, duration_ms, event: type };
  });
}
