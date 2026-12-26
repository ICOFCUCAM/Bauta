import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { SecretBox } from '../auth/mfa.js';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { OBJECT_BY_TYPE, STRIPE_OBJECTS, installSql, quoteIdent as q, type StripeObject } from './stripe-objects.js';

/**
 * The Stripe Sync Engine (batch 9 theme 8): Stripe's customers, subscriptions, invoices and
 * other objects as tables in the project's database, so they can be joined with the app's own.
 *
 *   Install:   POST /admin/v1/integrations/stripe-sync {schema, secret_key, webhook_secret}
 *   Backfill:  POST …/backfill copies every object from the Stripe API (paged, resumable)
 *   Webhooks:  POST /stripe/v1/webhook keeps them current from Stripe's signed events
 *
 * Each event is applied once (its id is kept in `<schema>._events`), and an event older than the
 * version already kept never replaces it, so retries and out-of-order deliveries are harmless.
 */

const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const RESERVED = new Set([
  'public',
  'auth',
  'storage',
  'realtime',
  'bauta',
  'sentinel',
  'vault',
  'extensions',
  'graphql',
  'pgmq',
  'cron',
]);
const KEY_RE = /^(sk|rk)_(test|live)_[A-Za-z0-9]{10,250}$/;
/** Stripe's own limit on how old a signed event may be. */
const TOLERANCE_S = 300;

interface Row {
  schema_name: string;
  secret_key_enc: string;
  key_hint: string;
  webhook_secret_enc: string | null;
  account_id: string | null;
  livemode: boolean;
  backfill: Backfill;
  events_received: string;
  last_event_at: string | null;
  installed_at: string;
  installed_by: string | null;
}
interface Backfill {
  state?: 'running' | 'done' | 'failed';
  started_at?: string;
  finished_at?: string;
  /** Rows copied per table in this run. */
  counts?: Record<string, number>;
  /** Where the run is: the table, and the last id copied (a failed run resumes from it). */
  current?: string | null;
  cursor?: string | null;
  error?: string | null;
  objects?: string[];
}

/** Check a `Stripe-Signature` header: t=<unix>,v1=<hex hmac of "t.body">[,v1=…]. */
export function stripeSignatureOk(secret: string, body: string, header: unknown, now = Date.now()) {
  if (typeof header !== 'string') return false;
  const parts = header.split(',').map((p) => p.trim().split('='));
  const t = Number(parts.find(([k]) => k === 't')?.[1]);
  if (!Number.isFinite(t) || Math.abs(now / 1000 - t) > TOLERANCE_S) return false;
  const want = createHmac('sha256', secret).update(`${t}.${body}`).digest();
  return parts
    .filter(([k, v]) => k === 'v1' && v && /^[0-9a-f]+$/.test(v))
    .some(([, v]) => {
      const got = Buffer.from(v, 'hex');
      return got.length === want.length && timingSafeEqual(got, want);
    });
}

export class StripeSync {
  private box: SecretBox;
  private running?: Promise<void>;

  constructor(private ctx: Ctx) {
    this.box = new SecretBox(ctx.cfg.vaultKey, 'stripe-sync');
  }

  private async row(): Promise<Row | undefined> {
    return (await this.ctx.db.query<Row>(`SELECT * FROM bauta.stripe_sync WHERE id = 1`)).rows[0];
  }

  private async need(): Promise<Row> {
    const r = await this.row();
    if (!r) throw new ApiError(404, 'The Stripe Sync Engine is not installed', 'not_installed');
    return r;
  }

  /** One Stripe API call, with Stripe's own retry advice for rate limits and server errors. */
  async stripe(key: string, path: string, params: Record<string, string> = {}) {
    const url = new URL(`${this.ctx.cfg.stripeApiUrl}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(url, {
          headers: { authorization: `Bearer ${key}`, 'user-agent': 'Bauta-StripeSync/1' },
          signal: AbortSignal.timeout(30_000),
        });
      } catch (e) {
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
          continue;
        }
        throw new ApiError(502, `Stripe could not be reached: ${(e as Error).message}`, 'stripe_unreachable');
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 4) {
        const wait = Number(res.headers.get('retry-after')) * 1000 || 500 * 2 ** attempt;
        await new Promise((r) => setTimeout(r, Math.min(wait, 10_000)));
        continue;
      }
      const body = (await res.json().catch(() => ({}))) as Record<string, any>;
      if (!res.ok) {
        const message = body?.error?.message ?? `HTTP ${res.status}`;
        throw new ApiError(
          res.status === 401 ? 400 : 502,
          `Stripe refused the request: ${message}`,
          res.status === 401 ? 'stripe_key_invalid' : 'stripe_error',
        );
      }
      return body;
    }
  }

  async status() {
    const r = await this.row();
    if (!r)
      return {
        installed: false,
        objects: STRIPE_OBJECTS.map((o) => ({ object: o.object, table: o.table, label: o.label, backfill: !!o.list })),
      };
    const s = q(r.schema_name);
    const counts = (
      await this.ctx.db.query<{ t: string; n: string; latest: string | null }>(
        STRIPE_OBJECTS.map(
          (o) =>
            `SELECT '${o.table}' AS t, count(*) FILTER (WHERE NOT deleted) AS n, max(synced_at) AS latest FROM ${s}.${q(o.table)}`,
        ).join(' UNION ALL '),
      )
    ).rows;
    const by = new Map(counts.map((c) => [c.t, c]));
    const events = (
      await this.ctx.db.query(
        `SELECT id, type, object_type, object_id, created, received_at, status, error FROM ${s}._events ORDER BY received_at DESC LIMIT 25`,
      )
    ).rows;
    const failed = Number(
      (
        await this.ctx.db.query(
          `SELECT count(*) AS n FROM ${s}._events WHERE status = 'failed' AND received_at > now() - interval '1 day'`,
        )
      ).rows[0].n,
    );
    return {
      installed: true,
      schema: r.schema_name,
      account_id: r.account_id,
      livemode: r.livemode,
      key_hint: r.key_hint,
      webhook_secret_set: !!r.webhook_secret_enc,
      webhook_url: `${this.ctx.cfg.auth.externalUrl.replace(/\/+$/, '')}/stripe/v1/webhook`,
      events_received: Number(r.events_received),
      events_failed_24h: failed,
      last_event_at: r.last_event_at,
      installed_at: r.installed_at,
      installed_by: r.installed_by,
      backfill: r.backfill,
      objects: STRIPE_OBJECTS.map((o) => ({
        object: o.object,
        table: o.table,
        label: o.label,
        backfill: !!o.list,
        rows: Number(by.get(o.table)?.n ?? 0),
        last_synced_at: by.get(o.table)?.latest ?? null,
      })),
      events,
    };
  }

  /** Check the key with Stripe, create the schema and its tables, and keep the keys sealed. */
  async install(input: { schema?: unknown; secret_key?: unknown; webhook_secret?: unknown }, by: string) {
    if (await this.row()) throw new ApiError(409, 'The Stripe Sync Engine is already installed', 'exists');
    const schema = input.schema === undefined || input.schema === '' ? 'stripe' : input.schema;
    if (typeof schema !== 'string' || !SCHEMA_RE.test(schema) || RESERVED.has(schema) || schema.startsWith('pg_'))
      throw new ApiError(400, 'schema: lowercase letters, digits and _, not a schema BautaBase or PostgreSQL uses');
    const key = this.checkKey(input.secret_key);
    const webhook = this.checkWebhookSecret(input.webhook_secret);
    if ((await this.ctx.db.query(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [schema])).rowCount)
      throw new ApiError(
        409,
        `The schema ${schema} already exists; choose another name (Stripe Wrappers tables, for example, often live in "stripe")`,
        'schema_exists',
      );
    const account = await this.stripe(key, '/v1/account');
    const c = await this.ctx.db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(installSql(schema));
      await c.query(
        `INSERT INTO bauta.stripe_sync (id, schema_name, secret_key_enc, key_hint, webhook_secret_enc, account_id, livemode, installed_by)
         VALUES (1, $1, $2, $3, $4, $5, $6, $7)`,
        [
          schema,
          this.box.seal(Buffer.from(key)),
          hint(key),
          webhook && this.box.seal(Buffer.from(webhook)),
          typeof account.id === 'string' ? account.id : null,
          key.includes('_live_'),
          by,
        ],
      );
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    await this.ctx.schema.load().catch(() => {});
    return this.status();
  }

  private checkKey(v: unknown) {
    if (typeof v !== 'string' || !KEY_RE.test(v.trim()))
      throw new ApiError(
        400,
        'secret_key: a Stripe secret or restricted key (sk_… or rk_…); a restricted key needs read access to the objects you sync',
        'invalid_key',
      );
    return v.trim();
  }

  private checkWebhookSecret(v: unknown) {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v !== 'string' || !/^whsec_[A-Za-z0-9+/=]{10,200}$/.test(v.trim()))
      throw new ApiError(
        400,
        'webhook_secret: the endpoint’s signing secret from Stripe (whsec_…)',
        'invalid_webhook_secret',
      );
    return v.trim();
  }

  async update(input: { secret_key?: unknown; webhook_secret?: unknown }) {
    await this.need();
    if (input.secret_key !== undefined) {
      const key = this.checkKey(input.secret_key);
      const account = await this.stripe(key, '/v1/account');
      await this.ctx.db.query(
        `UPDATE bauta.stripe_sync SET secret_key_enc = $1, key_hint = $2, account_id = $3, livemode = $4, updated_at = now()`,
        [this.box.seal(Buffer.from(key)), hint(key), account.id ?? null, key.includes('_live_')],
      );
    }
    if (input.webhook_secret !== undefined) {
      const w = this.checkWebhookSecret(input.webhook_secret);
      await this.ctx.db.query(`UPDATE bauta.stripe_sync SET webhook_secret_enc = $1, updated_at = now()`, [
        w && this.box.seal(Buffer.from(w)),
      ]);
    }
    return this.status();
  }

  /** Remove the integration; the synced tables are kept unless `dropSchema`. */
  async uninstall(dropSchema: boolean) {
    const r = await this.need();
    if (this.running) throw new ApiError(409, 'A backfill is running; wait for it to finish', 'backfill_running');
    if (dropSchema) await this.ctx.db.query(`DROP SCHEMA IF EXISTS ${q(r.schema_name)} CASCADE`);
    await this.ctx.db.query(`DELETE FROM bauta.stripe_sync WHERE id = 1`);
    await this.ctx.schema.load().catch(() => {});
    return { uninstalled: true, schema: r.schema_name, dropped: dropSchema };
  }

  /**
   * Keep one object as Stripe sent it. `at` is when that version was current at Stripe: a
   * version older than the one kept is skipped (returns false).
   */
  async upsert(schema: string, obj: Record<string, any>, at: Date, deleted = false): Promise<boolean> {
    const def = OBJECT_BY_TYPE.get(obj.object);
    if (!def || typeof obj.id !== 'string') return false;
    const t = `${q(schema)}.${q(def.table)}`;
    const r = await this.ctx.db.query(
      `INSERT INTO ${t} (id, raw, deleted, last_event_at, synced_at) VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (id) DO UPDATE SET
         -- A deletion keeps the last full version: Stripe sends only the id with "deleted": true.
         raw = CASE WHEN EXCLUDED.deleted AND (EXCLUDED.raw - 'deleted' - 'id' - 'object') = '{}'::jsonb
                    THEN ${t}.raw ELSE EXCLUDED.raw END,
         deleted = EXCLUDED.deleted, last_event_at = EXCLUDED.last_event_at, synced_at = now()
       WHERE ${t}.last_event_at IS NULL OR ${t}.last_event_at <= EXCLUDED.last_event_at`,
      [obj.id, JSON.stringify(obj), deleted || obj.deleted === true, at.toISOString()],
    );
    if (!r.rowCount) return false;
    // A subscription carries its items: keep them, and drop the ones it no longer has.
    if (def.object === 'subscription' && Array.isArray(obj.items?.data)) {
      const items = obj.items.data.filter((i: any) => i && typeof i.id === 'string');
      for (const i of items)
        await this.upsert(schema, { ...i, object: 'subscription_item', subscription: obj.id }, at, deleted);
      await this.ctx.db.query(
        `UPDATE ${q(schema)}.subscription_items SET deleted = true, synced_at = now()
          WHERE subscription = $1 AND NOT deleted AND NOT (id = ANY($2::text[]))`,
        [obj.id, items.map((i: any) => i.id)],
      );
    }
    return true;
  }

  /** Apply one signed webhook event. */
  async event(raw: string, signature: unknown) {
    const r = await this.row();
    if (!r) throw new ApiError(404, 'The Stripe Sync Engine is not installed', 'not_installed');
    if (!r.webhook_secret_enc)
      throw new ApiError(409, 'Add the webhook signing secret (whsec_…) to receive Stripe events', 'no_webhook_secret');
    const secret = this.box.open(r.webhook_secret_enc).toString('utf8');
    if (!stripeSignatureOk(secret, raw, signature))
      throw new ApiError(400, 'The Stripe-Signature header is missing, wrong or too old', 'invalid_signature');
    let ev: Record<string, any>;
    try {
      ev = JSON.parse(raw);
    } catch {
      throw new ApiError(400, 'The body is not JSON', 'invalid_json');
    }
    if (typeof ev.id !== 'string' || typeof ev.type !== 'string' || typeof ev.data?.object !== 'object')
      throw new ApiError(400, 'Not a Stripe event', 'invalid_event');
    const s = q(r.schema_name);
    const obj = ev.data.object as Record<string, any>;
    const at = new Date((Number(ev.created) || Date.now() / 1000) * 1000);
    const known = OBJECT_BY_TYPE.has(obj.object);
    // Claim the event first: a retry of an event already applied changes nothing.
    const claimed = await this.ctx.db.query(
      `INSERT INTO ${s}._events (id, type, object_type, object_id, created, status)
       VALUES ($1, $2, $3, $4, $5, $6)
       -- A failed event is applied again when Stripe retries it.
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, error = NULL, received_at = now()
       WHERE ${s}._events.status = 'failed'`,
      [ev.id, ev.type, obj.object ?? null, obj.id ?? null, at.toISOString(), known ? 'applied' : 'ignored'],
    );
    if (!claimed.rowCount) return { received: true, duplicate: true };
    await this.ctx.db.query(
      `UPDATE bauta.stripe_sync SET events_received = events_received + 1, last_event_at = now()`,
    );
    if (!known) return { received: true, ignored: true };
    try {
      const applied = await this.upsert(r.schema_name, obj, at, ev.type.endsWith('.deleted'));
      if (!applied) await this.ctx.db.query(`UPDATE ${s}._events SET status = 'stale' WHERE id = $1`, [ev.id]);
      return { received: true, applied };
    } catch (e) {
      await this.ctx.db.query(`UPDATE ${s}._events SET status = 'failed', error = $2 WHERE id = $1`, [
        ev.id,
        (e as Error).message.slice(0, 500),
      ]);
      this.ctx.telemetry?.log({
        service: 'stripe_sync',
        level: 'error',
        event: 'stripe_sync.event_failed',
        message: `Stripe event ${ev.id} (${ev.type}) failed: ${(e as Error).message}`,
        data: { event: ev.id, type: ev.type },
      });
      // Stripe retries a failed delivery for days; a later retry can succeed.
      throw new ApiError(500, 'The event could not be applied; Stripe will retry it', 'event_failed');
    }
  }

  /**
   * Copy every object from the Stripe API, table by table, 100 at a time. A failed run resumes
   * from the last object copied. Runs in the background; `status()` shows its progress.
   */
  async backfill(objects?: unknown, opts: { wait?: boolean; resume?: boolean } = {}) {
    const r = await this.need();
    if (this.running || r.backfill.state === 'running') {
      const stale = r.backfill.started_at && Date.now() - Date.parse(r.backfill.started_at) > 6 * 3600_000;
      if (this.running || !stale) throw new ApiError(409, 'A backfill is already running', 'backfill_running');
    }
    let wanted = STRIPE_OBJECTS.filter((o) => o.list);
    if (objects !== undefined && objects !== null) {
      if (!Array.isArray(objects) || objects.some((o) => typeof o !== 'string'))
        throw new ApiError(400, 'objects: a list of tables, e.g. ["customers", "subscriptions"]');
      const unknown = (objects as string[]).filter((t) => !wanted.some((o) => o.table === t));
      if (unknown.length)
        throw new ApiError(400, `Not backfilled from the API: ${unknown.join(', ')}`, 'unknown_object');
      wanted = wanted.filter((o) => (objects as string[]).includes(o.table));
    }
    const resume = opts.resume && r.backfill.state === 'failed' ? r.backfill : null;
    const state: Backfill = {
      state: 'running',
      started_at: new Date().toISOString(),
      counts: resume?.counts ?? {},
      current: resume?.current ?? null,
      cursor: resume?.cursor ?? null,
      error: null,
      objects: resume?.objects ?? wanted.map((o) => o.table),
    };
    if (resume) wanted = STRIPE_OBJECTS.filter((o) => state.objects!.includes(o.table));
    await this.save(state);
    const key = this.box.open(r.secret_key_enc).toString('utf8');
    this.running = this.run(r.schema_name, key, wanted, state).finally(() => (this.running = undefined));
    if (opts.wait) await this.running;
    return (await this.row())!.backfill;
  }

  private save(b: Backfill) {
    return this.ctx.db.query(`UPDATE bauta.stripe_sync SET backfill = $1, updated_at = now()`, [JSON.stringify(b)]);
  }

  private async run(schema: string, key: string, objects: StripeObject[], state: Backfill) {
    try {
      let skipping = !!state.current;
      for (const o of objects) {
        if (skipping && o.table !== state.current) continue;
        let cursor = skipping ? state.cursor : null;
        skipping = false;
        state.current = o.table;
        for (;;) {
          const at = new Date();
          const page = await this.stripe(key, o.list!, {
            limit: '100',
            ...o.params,
            ...(cursor ? { starting_after: cursor } : {}),
          });
          const data = Array.isArray(page.data) ? page.data : [];
          for (const obj of data) await this.upsert(schema, obj, at);
          state.counts![o.table] = (state.counts![o.table] ?? 0) + data.length;
          cursor = data.length ? data[data.length - 1].id : cursor;
          state.cursor = cursor;
          await this.save(state);
          if (!page.has_more || !data.length) break;
        }
        state.cursor = null;
      }
      state.state = 'done';
      state.current = null;
      state.finished_at = new Date().toISOString();
    } catch (e) {
      state.state = 'failed';
      state.error = (e as Error).message;
      state.finished_at = new Date().toISOString();
    }
    await this.save(state).catch(() => {});
  }

  /** Fetch one object again from Stripe and keep it (for a row that looks out of date). */
  async refresh(table: string, id: string) {
    const r = await this.need();
    const def = STRIPE_OBJECTS.find((o) => o.table === table && o.list);
    if (!def) throw new ApiError(400, `${table} can't be fetched one by one`, 'unknown_object');
    if (!/^[A-Za-z0-9_]{3,255}$/.test(id)) throw new ApiError(400, 'id: a Stripe object id');
    const key = this.box.open(r.secret_key_enc).toString('utf8');
    const obj = await this.stripe(key, `${def.list}/${encodeURIComponent(id)}`);
    await this.upsert(r.schema_name, obj, new Date());
    return obj;
  }

  async close() {
    await this.running?.catch(() => {});
  }
}

const hint = (key: string) => `${key.slice(0, 8)}…${key.slice(-4)}`;

export function stripeSyncRoutes(app: FastifyInstance, ctx: Ctx, sync: StripeSync) {
  const who = (c: { actor?: unknown; sub?: unknown; role: string }) => String(c.actor ?? c.sub ?? c.role);

  app.get('/admin/v1/integrations/stripe-sync', async (req) => {
    await requireService(ctx, req);
    return sync.status();
  });

  app.post('/admin/v1/integrations/stripe-sync', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const r = await sync.install(b, who(admin));
    await audit(ctx, req, admin, 'stripe_sync.install', r.schema ?? null, {
      account: r.account_id,
      livemode: r.livemode,
      webhook_secret: r.webhook_secret_set,
    });
    if (b.backfill === true) await sync.backfill();
    return reply.code(201).send(await sync.status());
  });

  app.patch('/admin/v1/integrations/stripe-sync', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const r = await sync.update(b);
    await audit(ctx, req, admin, 'stripe_sync.update', r.schema ?? null, {
      secret_key: b.secret_key !== undefined,
      webhook_secret: b.webhook_secret !== undefined,
    });
    return r;
  });

  app.post('/admin/v1/integrations/stripe-sync/backfill', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as { objects?: unknown; resume?: unknown; wait?: unknown };
    const r = await sync.backfill(b.objects, { resume: b.resume === true, wait: b.wait === true });
    await audit(ctx, req, admin, 'stripe_sync.backfill', null, { objects: r.objects, resume: b.resume === true });
    return reply.code(202).send(r);
  });

  app.post('/admin/v1/integrations/stripe-sync/refresh', async (req) => {
    await requireService(ctx, req);
    const b = (req.body ?? {}) as { table?: unknown; id?: unknown };
    if (typeof b.table !== 'string' || typeof b.id !== 'string') throw new ApiError(400, 'table and id are required');
    const obj = await sync.refresh(b.table, b.id);
    return { refreshed: true, id: obj.id };
  });

  app.delete('/admin/v1/integrations/stripe-sync', async (req) => {
    const admin = await requireService(ctx, req);
    const drop = (req.query as { drop_schema?: string }).drop_schema === 'true';
    const r = await sync.uninstall(drop);
    await audit(ctx, req, admin, 'stripe_sync.uninstall', r.schema, { dropped: drop });
    return r;
  });

  void app.register(async (scope) => {
    // The signature covers the exact bytes Stripe sent: keep the body as text.
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 1024 * 1024 }, (_r, body, done) =>
      done(null, body),
    );
    scope.post('/stripe/v1/webhook', async (req) =>
      sync.event(typeof req.body === 'string' ? req.body : '', req.headers['stripe-signature']),
    );
  });
}
