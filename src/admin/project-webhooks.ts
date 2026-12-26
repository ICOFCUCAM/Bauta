import { createHmac, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { SecretBox } from '../auth/mfa.js';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { post, validateWebhookUrl } from '../webhooks/index.js';

/**
 * Project event webhooks (gap batch 7). Every action written to the audit log — a member invited,
 * a key revoked, a backup restored, a setting changed — is also an event that webhooks can
 * subscribe to, by exact name (`api_key.revoke`), by prefix (`member.*`) or all of them (`*`).
 *
 * Deliveries are signed the Standard Webhooks way (webhook-id, webhook-timestamp and
 * webhook-signature headers: `v1,` + base64 HMAC-SHA256 of `id.timestamp.body` under the secret),
 * go through the same private-network guard as database webhooks, and retry with backoff.
 */

const MAX_ATTEMPTS = 8;
const BATCH = 20;
const TIMEOUT_MS = 10_000;
const NAME_RE = /^.{1,100}$/s;
const EVENT_RE = /^(\*|[a-z0-9_.:-]{1,100}\*?)$/;

export interface ProjectWebhook {
  id: string;
  name: string;
  url: string;
  events: string[];
  enabled: boolean;
  created_by: string;
  created_at: string;
  updated_at: string;
}

const COLUMNS = `id, name, url, events, enabled, created_by, created_at, updated_at`;

/** The Standard Webhooks signature header value for one delivery. */
export function signStandard(secret: string, id: string, timestamp: number, body: string) {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`;
}

/** Delay before attempt n+1: 30 s doubling, at most 6 hours. */
export const projectRetryDelay = (attempt: number) => Math.min(6 * 3600, 30 * 2 ** Math.max(0, attempt - 1));

export class ProjectWebhooks {
  private box: SecretBox;
  private timer?: NodeJS.Timeout;
  /** The tick in progress, so that ticks never overlap. */
  private running: Promise<number> | null = null;

  constructor(
    private ctx: Ctx,
    private allowPrivate: boolean,
  ) {
    this.box = new SecretBox(ctx.cfg.jwtSecret, 'project-webhook-secret');
  }

  start(intervalMs = 1000) {
    // The timer skips a beat while a tick runs; a tick called directly waits for it instead.
    this.timer = setInterval(() => {
      if (!this.running) void this.tick();
    }, intervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Queue an event for every enabled webhook that subscribes to it. Never throws. */
  async emit(event: string, payload: Record<string, unknown>) {
    try {
      await this.ctx.db.query(
        `INSERT INTO bauta.project_webhook_deliveries (webhook_id, event, payload)
         SELECT w.id, $1, $2 FROM bauta.project_webhooks w
          WHERE w.enabled AND EXISTS (
                SELECT 1 FROM unnest(w.events) e
                 WHERE e = '*' OR e = $1 OR (right(e, 1) = '*' AND starts_with($1, left(e, -1))))`,
        [event, payload],
      );
    } catch (err) {
      this.ctx.log.warn({ err, event }, 'project webhooks: could not queue event');
    }
  }

  private secretOf(enc: string) {
    return this.box.open(enc).toString('utf8');
  }

  async tick(): Promise<number> {
    // A tick asked for while another runs waits for it and then runs, so what was due is sent.
    while (this.running) await this.running.catch(() => 0);
    const run = this.runTick();
    this.running = run;
    try {
      return await run;
    } finally {
      if (this.running === run) this.running = null;
    }
  }

  private async runTick(): Promise<number> {
    try {
      const { rows } = await this.ctx.db.query(
        `UPDATE bauta.project_webhook_deliveries d
            SET attempts = attempts + 1, next_at = now() + interval '2 minutes'
          WHERE d.id IN (SELECT id FROM bauta.project_webhook_deliveries
                          WHERE status = 'pending' AND next_at <= now()
                          ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
        RETURNING d.id, d.event, d.payload, d.attempts, d.created_at,
                  (SELECT json_build_object('url', w.url, 'secret_enc', w.secret_enc, 'enabled', w.enabled)
                     FROM bauta.project_webhooks w WHERE w.id = d.webhook_id) AS hook`,
        [BATCH],
      );
      await Promise.all(rows.map((r) => this.deliver(r)));
      return rows.length;
    } catch (err) {
      this.ctx.log.warn({ err }, 'project webhooks: worker tick failed');
      return 0;
    }
  }

  /** The request a delivery sends. */
  request(secret: string, id: string, event: string, payload: Record<string, unknown>, at: Date) {
    const timestamp = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ type: event, timestamp: at.toISOString(), data: payload });
    return {
      body,
      headers: {
        'user-agent': 'Bauta-Webhooks/1',
        'webhook-id': id,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': signStandard(secret, id, timestamp, body),
      },
    };
  }

  private async send(
    url: string,
    secret: string,
    id: string,
    event: string,
    payload: Record<string, unknown>,
    at: Date,
  ) {
    const { body, headers } = this.request(secret, id, event, payload, at);
    try {
      validateWebhookUrl(url, this.allowPrivate, false);
    } catch (e) {
      return { status: 0, error: `blocked: ${(e as Error).message}` };
    }
    try {
      const { status } = await post(url, body, headers, this.allowPrivate, TIMEOUT_MS);
      return { status, error: status >= 200 && status < 300 ? null : `HTTP ${status}` };
    } catch (e) {
      return { status: 0, error: (e as Error).message.slice(0, 500) };
    }
  }

  private async deliver(r: {
    id: string;
    event: string;
    payload: Record<string, unknown>;
    attempts: number;
    created_at: Date;
    hook: { url: string; secret_enc: string; enabled: boolean } | null;
  }) {
    const { db } = this.ctx;
    if (!r.hook || !r.hook.enabled) {
      await db.query(
        `UPDATE bauta.project_webhook_deliveries SET status = 'failed', last_error = 'webhook disabled' WHERE id = $1`,
        [r.id],
      );
      return;
    }
    const { status, error } = await this.send(
      r.hook.url,
      this.secretOf(r.hook.secret_enc),
      `evt_${r.id}`,
      r.event,
      r.payload,
      r.created_at,
    );
    if (!error) {
      await db.query(
        `UPDATE bauta.project_webhook_deliveries SET status = 'delivered', delivered_at = now(), last_status = $2,
                last_error = NULL WHERE id = $1 AND attempts = $3`,
        [r.id, status, r.attempts],
      );
      return;
    }
    const failed = r.attempts >= MAX_ATTEMPTS;
    await db.query(
      `UPDATE bauta.project_webhook_deliveries
          SET status = $2, last_status = $3, last_error = $4, next_at = now() + make_interval(secs => $5)
        WHERE id = $1 AND attempts = $6 AND status = 'pending'`,
      [r.id, failed ? 'failed' : 'pending', status || null, error, projectRetryDelay(r.attempts), r.attempts],
    );
    if (error.startsWith('blocked:')) {
      this.ctx.sentinel.record({
        ip: '-',
        kind: 'webhook_ssrf_blocked',
        category: 'ssrf',
        severity: 4,
        detail: { project_webhook: r.hook.url, error },
      });
    }
  }

  // ------------------------------------------------------------------ management

  async list(): Promise<ProjectWebhook[]> {
    const { rows } = await this.ctx.db.query(
      `SELECT ${COLUMNS},
              (SELECT json_build_object('pending', count(*) FILTER (WHERE status = 'pending'),
                                        'failed', count(*) FILTER (WHERE status = 'failed'),
                                        'delivered', count(*) FILTER (WHERE status = 'delivered'))
                 FROM bauta.project_webhook_deliveries d
                WHERE d.webhook_id = w.id AND d.created_at > now() - interval '7 days') AS last_7_days
         FROM bauta.project_webhooks w ORDER BY created_at`,
    );
    return rows;
  }

  validate(body: Record<string, unknown>, partial: boolean) {
    const out: { name?: string; url?: string; events?: string[]; enabled?: boolean } = {};
    if (body.name !== undefined || !partial) {
      if (typeof body.name !== 'string' || !NAME_RE.test(body.name.trim()))
        throw new ApiError(400, 'name is required (at most 100 characters)');
      out.name = body.name.trim();
    }
    if (body.url !== undefined || !partial)
      out.url = validateWebhookUrl(body.url, this.allowPrivate, this.ctx.cfg.env === 'production');
    if (body.events !== undefined || !partial) {
      const ev = body.events;
      if (!Array.isArray(ev) || ev.length < 1 || ev.length > 50)
        throw new ApiError(400, 'events must list 1 to 50 event names (or "*" for all)');
      for (const e of ev)
        if (typeof e !== 'string' || !EVENT_RE.test(e))
          throw new ApiError(400, `Not an event name or pattern: ${String(e)}`, 'invalid_event');
      out.events = [...new Set(ev as string[])];
    }
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw new ApiError(400, 'enabled must be true or false');
      out.enabled = body.enabled;
    }
    return out;
  }

  async create(body: Record<string, unknown>, by: string) {
    const v = this.validate(body, false);
    const secret = `whsec_${randomBytes(24).toString('base64')}`;
    const { rows } = await this.ctx.db.query(
      `INSERT INTO bauta.project_webhooks (name, url, events, enabled, secret_enc, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${COLUMNS}`,
      [v.name, v.url, v.events, v.enabled ?? true, this.box.seal(Buffer.from(secret)), by],
    );
    return { ...rows[0], secret };
  }

  async update(id: string, body: Record<string, unknown>) {
    const v = this.validate(body, true);
    const { rows } = await this.ctx.db.query(
      `UPDATE bauta.project_webhooks SET name = coalesce($2, name), url = coalesce($3, url),
              events = coalesce($4, events), enabled = coalesce($5, enabled), updated_at = now()
        WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, v.name ?? null, v.url ?? null, v.events ?? null, v.enabled ?? null],
    );
    if (!rows[0]) throw new ApiError(404, 'No such webhook');
    return rows[0] as ProjectWebhook;
  }

  async rotateSecret(id: string) {
    const secret = `whsec_${randomBytes(24).toString('base64')}`;
    const { rowCount } = await this.ctx.db.query(
      `UPDATE bauta.project_webhooks SET secret_enc = $2, updated_at = now() WHERE id = $1`,
      [id, this.box.seal(Buffer.from(secret))],
    );
    if (!rowCount) throw new ApiError(404, 'No such webhook');
    return secret;
  }

  async remove(id: string) {
    const { rows } = await this.ctx.db.query(`DELETE FROM bauta.project_webhooks WHERE id = $1 RETURNING name`, [id]);
    if (!rows[0]) throw new ApiError(404, 'No such webhook');
    return rows[0].name as string;
  }

  /** Send a `ping` event now and report what the receiver answered (not queued, not retried). */
  async test(id: string) {
    const { rows } = await this.ctx.db.query(`SELECT url, secret_enc FROM bauta.project_webhooks WHERE id = $1`, [id]);
    if (!rows[0]) throw new ApiError(404, 'No such webhook');
    const started = performance.now();
    const res = await this.send(
      rows[0].url,
      this.secretOf(rows[0].secret_enc),
      `evt_test_${randomBytes(6).toString('hex')}`,
      'ping',
      { message: 'A test event from BautaBase' },
      new Date(),
    );
    return {
      ok: !res.error,
      status: res.status || null,
      error: res.error,
      duration_ms: Math.round(performance.now() - started),
    };
  }

  async deliveries(id: string, q: { status?: string; limit?: number }) {
    if (q.status && !['pending', 'delivered', 'failed'].includes(q.status))
      throw new ApiError(400, 'status must be pending, delivered or failed');
    const { rows } = await this.ctx.db.query(
      `SELECT id::text, event, payload, status, attempts, next_at, last_status, last_error, created_at, delivered_at
         FROM bauta.project_webhook_deliveries
        WHERE webhook_id = $1 AND ($2::text IS NULL OR status = $2)
        ORDER BY id DESC LIMIT $3`,
      [id, q.status ?? null, Math.min(Math.max(q.limit ?? 50, 1), 200)],
    );
    return rows;
  }

  /** Queue a failed (or delivered) delivery to go again. */
  async redeliver(id: string, deliveryId: string) {
    const { rowCount } = await this.ctx.db.query(
      `UPDATE bauta.project_webhook_deliveries SET status = 'pending', attempts = 0, next_at = now(), last_error = NULL
        WHERE id = $2::bigint AND webhook_id = $1 AND status <> 'pending'`,
      [id, deliveryId],
    );
    if (!rowCount) throw new ApiError(404, 'No such delivery, or it is still being sent');
  }
}

const UUID = /^[0-9a-f-]{36}$/i;
const idOf = (req: FastifyRequest) => {
  const id = (req.params as { id: string }).id;
  if (!UUID.test(id)) throw new ApiError(404, 'No such webhook');
  return id;
};

export function projectWebhookRoutes(app: FastifyInstance, ctx: Ctx, hooks: ProjectWebhooks) {
  const P = '/admin/v1/project-webhooks';
  app.get(P, async (req) => {
    await requireService(ctx, req);
    return { items: await hooks.list() };
  });
  app.post(P, async (req, reply) => {
    const claims = await requireService(ctx, req);
    const by = String(claims.actor ?? claims.sub ?? claims.role);
    const hook = await hooks.create((req.body ?? {}) as Record<string, unknown>, by);
    await audit(ctx, req, claims, 'project_webhook.create', hook.name, { url: hook.url, events: hook.events });
    return reply.code(201).send(hook);
  });
  /** One endpoint, with its last 7 days (Studio's #/api/~webhooks/<id>). */
  app.get(`${P}/:id`, async (req) => {
    await requireService(ctx, req);
    const id = idOf(req);
    const hook = (await hooks.list()).find((w) => w.id === id);
    if (!hook) throw new ApiError(404, 'No such webhook');
    return hook;
  });
  app.patch(`${P}/:id`, async (req) => {
    const claims = await requireService(ctx, req);
    const hook = await hooks.update(idOf(req), (req.body ?? {}) as Record<string, unknown>);
    await audit(ctx, req, claims, 'project_webhook.update', hook.name, {
      url: hook.url,
      events: hook.events,
      enabled: hook.enabled,
    });
    return hook;
  });
  app.delete(`${P}/:id`, async (req, reply) => {
    const claims = await requireService(ctx, req);
    const name = await hooks.remove(idOf(req));
    await audit(ctx, req, claims, 'project_webhook.delete', name);
    return reply.code(204).send();
  });
  app.post(`${P}/:id/rotate-secret`, async (req) => {
    const claims = await requireService(ctx, req);
    const secret = await hooks.rotateSecret(idOf(req));
    await audit(ctx, req, claims, 'project_webhook.rotate_secret', idOf(req));
    return { secret };
  });
  app.post(`${P}/:id/test`, async (req) => {
    await requireService(ctx, req);
    return hooks.test(idOf(req));
  });
  app.get(`${P}/:id/deliveries`, async (req) => {
    await requireService(ctx, req);
    const q = req.query as { status?: string; limit?: string };
    return {
      items: await hooks.deliveries(idOf(req), { status: q.status, limit: q.limit ? Number(q.limit) : undefined }),
    };
  });
  app.post(`${P}/:id/deliveries/:delivery/redeliver`, async (req, reply) => {
    const claims = await requireService(ctx, req);
    const delivery = (req.params as { delivery: string }).delivery;
    if (!/^\d{1,18}$/.test(delivery)) throw new ApiError(404, 'No such delivery');
    await hooks.redeliver(idOf(req), delivery);
    await audit(ctx, req, claims, 'project_webhook.redeliver', idOf(req), { delivery });
    return reply.code(202).send({ queued: true });
  });
}
