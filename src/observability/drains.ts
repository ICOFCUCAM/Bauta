import { createHmac, randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { SecretBox } from '../auth/mfa.js';
import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { S3Client } from '../storage/s3.js';
import { validateWebhookUrl } from '../webhooks/index.js';
import { LEVELS } from './telemetry.js';

/**
 * Log drains (design 07): the unified log shipped to other systems, in batches of up to 1,000
 * entries every few seconds. Each drain keeps a cursor (the last log id sent), so nothing is sent
 * twice or skipped, also across restarts; a failing destination is retried on the next round,
 * from where it stopped. One server ships at a time (advisory lock).
 *
 *  http     NDJSON POST, signed (X-Bauta-Signature), optional bearer token
 *  datadog  Datadog Logs intake (DD-API-KEY)
 *  loki     Grafana Loki push API (bearer token or basic auth)
 *  otlp     OpenTelemetry OTLP/HTTP JSON logs (/v1/logs)
 *  s3       gzipped NDJSON files in an S3-compatible bucket
 *
 * A drain ships either the unified log (source "logs") or the admin audit log (source "audit",
 * batch 9 theme 6): who changed what, as entries with service "audit" and the action as event,
 * optionally only actions starting with the given prefixes (member., settings., ...).
 */

export const DRAIN_KINDS = ['http', 'datadog', 'loki', 'otlp', 's3'] as const;
const LOCK = 0x44524e53; // "DRNS"
const BATCH = 1000;

interface DrainRow {
  id: string;
  name: string;
  kind: (typeof DRAIN_KINDS)[number];
  config: Record<string, string>;
  secret_sealed: string | null;
  services: string[] | null;
  min_level: string;
  cursor: string;
  source?: 'logs' | 'audit';
  actions?: string[] | null;
}

export const DRAIN_SOURCES = ['logs', 'audit'] as const;

/** An audit entry in the shape of a log entry, so every destination formats it the same way. */
export function auditEntry(r: Record<string, unknown>): Record<string, unknown> {
  return {
    id: r.id,
    at: r.at,
    service: 'audit',
    level: 'info',
    event: r.action,
    request_id: r.request_id ?? null,
    ip: r.ip ?? null,
    message: `${r.actor} ${r.action}${r.target ? ` ${r.target}` : ''}`,
    data: {
      actor: r.actor,
      action: r.action,
      target: r.target ?? null,
      detail: r.detail ?? {},
      // The entry's place in the audit hash chain: a copy kept here can prove the history later.
      prev_hash: r.prev_hash ?? null,
      hash: r.hash ?? null,
    },
  };
}

const SEVERITY: Record<string, number> = { debug: 5, info: 9, warn: 13, error: 17 };

export class DrainShipper {
  private timer?: NodeJS.Timeout;
  private box: SecretBox;
  private running?: Promise<unknown>;

  constructor(
    private db: Database,
    secret: string,
    private fetch: typeof globalThis.fetch,
    private warn: (m: string) => void,
    private opts: { allowPrivate: boolean; production: boolean; settleSeconds: number },
  ) {
    this.box = new SecretBox(secret, 'log-drain-encryption');
  }

  start() {
    this.timer = setInterval(() => void this.shipAll(), 5000);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
  }

  seal(secret: string) {
    return this.box.seal(Buffer.from(secret));
  }

  /** Validate a drain's settings; returns the stored config (secrets excluded). */
  validate(kind: string, config: Record<string, unknown>): Record<string, string> {
    if (!DRAIN_KINDS.includes(kind as (typeof DRAIN_KINDS)[number]))
      throw new ApiError(400, `kind must be one of ${DRAIN_KINDS.join(', ')}`);
    const c: Record<string, string> = {};
    const str = (k: string) => (typeof config[k] === 'string' && config[k] ? (config[k] as string).trim() : undefined);
    const url = (k: string, required = true) => {
      const v = str(k);
      if (!v) {
        if (required) throw new ApiError(400, `config.${k} is required`);
        return;
      }
      c[k] = validateWebhookUrl(v, this.opts.allowPrivate, this.opts.production).replace(/\/+$/, '');
    };
    switch (kind) {
      case 'http':
        url('url');
        break;
      case 'datadog':
        c.site = str('site') ?? 'datadoghq.com';
        if (!/^[a-z0-9.-]+$/.test(c.site)) throw new ApiError(400, 'config.site: e.g. datadoghq.com or datadoghq.eu');
        url('url', false);
        break;
      case 'loki':
        url('url');
        if (str('username')) c.username = str('username')!;
        break;
      case 'otlp':
        url('url');
        c.header = str('header') ?? 'authorization';
        if (!/^[a-z0-9-]{1,64}$/i.test(c.header)) throw new ApiError(400, 'config.header: a header name');
        break;
      case 's3':
        for (const k of ['endpoint', 'bucket', 'access_key_id'])
          if (!str(k)) throw new ApiError(400, `config.${k} is required`);
        url('endpoint');
        c.bucket = str('bucket')!;
        c.access_key_id = str('access_key_id')!;
        c.region = str('region') ?? 'us-east-1';
        c.prefix = (str('prefix') ?? 'bauta-logs/').replace(/^\/+/, '');
        break;
    }
    return c;
  }

  /** Ship every enabled drain now (one server at a time). */
  async shipAll(): Promise<Record<string, { sent: number; error?: string }>> {
    while (this.running) await this.running;
    const out: Record<string, { sent: number; error?: string }> = {};
    const work = (async () => {
      const lock = await this.db.pool.connect();
      try {
        if (!(await lock.query(`SELECT pg_try_advisory_lock($1) AS ok`, [LOCK])).rows[0].ok) return;
        try {
          const drains = (await this.db.query<DrainRow>(`SELECT * FROM bauta.log_drains WHERE enabled`)).rows;
          for (const d of drains) out[d.id] = await this.ship(d);
        } finally {
          await lock.query(`SELECT pg_advisory_unlock($1)`, [LOCK]).catch(() => {});
        }
      } finally {
        lock.release();
      }
    })();
    this.running = work;
    try {
      await work;
    } catch (e) {
      this.warn(`log drains: ${(e as Error).message}`);
    } finally {
      this.running = undefined;
    }
    return out;
  }

  private async ship(d: DrainRow): Promise<{ sent: number; error?: string }> {
    let sent = 0;
    const audit = d.source === 'audit';
    // Only rows that have settled: ids are assigned at insert but become visible at commit, so the
    // newest seconds could still gain rows with lower ids. Log batches commit within a second.
    const settled = (
      await this.db.query<{ id: string }>(
        `SELECT coalesce(max(id), 0) AS id FROM ${audit ? 'bauta.audit_log' : 'bauta.logs'}
          WHERE at < now() - make_interval(secs => $1)`,
        [this.opts.settleSeconds],
      )
    ).rows[0].id;
    for (let round = 0; round < 10; round++) {
      const rows = audit
        ? (
            await this.db.query(
              `SELECT id, at, actor, action, target, ip, request_id, detail, prev_hash, hash FROM bauta.audit_log
                WHERE id > $1 AND id <= $3
                  AND ($2::text[] IS NULL OR EXISTS (SELECT 1 FROM unnest($2::text[]) p WHERE action LIKE p || '%'))
                ORDER BY id LIMIT ${BATCH}`,
              [d.cursor, d.actions ?? null, settled],
            )
          ).rows.map(auditEntry)
        : (
            await this.db.query(
              `SELECT id, at, service, level, event, request_id, trace_id, method, route, path, status, duration_ms, bytes_in,
                  bytes_out, user_id, role, ip, user_agent, message, data
             FROM bauta.logs WHERE id > $1 AND id <= $4 AND ($2::text[] IS NULL OR service = ANY($2)) AND level = ANY($3)
            ORDER BY id LIMIT ${BATCH}`,
              [d.cursor, d.services, LEVELS.slice(LEVELS.indexOf(d.min_level as (typeof LEVELS)[number])), settled],
            )
          ).rows;
      // Nothing matching up to the settled point: move the cursor there, so filters don't rescan.
      if (!rows.length) {
        await this.db.query(`UPDATE bauta.log_drains SET cursor = greatest(cursor, $3) WHERE id = $1 AND cursor = $2`, [
          d.id,
          d.cursor,
          settled,
        ]);
        break;
      }
      try {
        await this.send(d, rows);
      } catch (e) {
        const error = (e as Error).message.slice(0, 500);
        await this.db.query(`UPDATE bauta.log_drains SET last_error = $2 WHERE id = $1`, [d.id, error]);
        return { sent, error };
      }
      const last = rows[rows.length - 1].id;
      await this.db.query(
        `UPDATE bauta.log_drains SET cursor = $2, shipped = shipped + $3, last_shipped_at = now(), last_error = NULL WHERE id = $1`,
        [d.id, last, rows.length],
      );
      d.cursor = last;
      sent += rows.length;
      if (rows.length < BATCH) break;
    }
    return { sent };
  }

  private async post(url: string, body: string | Buffer, headers: Record<string, string>) {
    const res = await this.fetch(url, {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : new Uint8Array(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    await res.body?.cancel().catch(() => {});
  }

  /** Send one batch to a drain (also used by "send a test"). */
  async send(d: Pick<DrainRow, 'kind' | 'config' | 'secret_sealed' | 'name'>, rows: Record<string, unknown>[]) {
    const secret = d.secret_sealed ? this.box.open(d.secret_sealed).toString() : '';
    const c = d.config;
    switch (d.kind) {
      case 'http': {
        const body = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
        const ts = Math.floor(Date.now() / 1000);
        const headers: Record<string, string> = { 'content-type': 'application/x-ndjson', 'x-bauta-drain': d.name };
        if (secret) {
          headers.authorization = `Bearer ${secret}`;
          headers['x-bauta-signature'] =
            `t=${ts},v1=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;
        }
        return this.post(c.url, body, headers);
      }
      case 'datadog':
        return this.post(
          c.url ?? `https://http-intake.logs.${c.site}/api/v2/logs`,
          JSON.stringify(
            rows.map((r) => ({
              ddsource: 'bauta',
              service: `bauta-${r.service}`,
              status: r.level,
              message: r.message ?? `${r.method ?? ''} ${r.path ?? r.event} ${r.status ?? ''}`.trim(),
              date: new Date(r.at as string).getTime(),
              ...flat(r),
            })),
          ),
          { 'content-type': 'application/json', 'dd-api-key': secret },
        );
      case 'loki': {
        const streams = new Map<string, { stream: Record<string, string>; values: [string, string][] }>();
        for (const r of rows) {
          const key = `${r.service}|${r.level}`;
          if (!streams.has(key))
            streams.set(key, {
              stream: { app: 'bauta', service: String(r.service), level: String(r.level) },
              values: [],
            });
          streams
            .get(key)!
            .values.push([`${BigInt(new Date(r.at as string).getTime()) * 1_000_000n}`, JSON.stringify(r)]);
        }
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (secret)
          headers.authorization = c.username
            ? `Basic ${Buffer.from(`${c.username}:${secret}`).toString('base64')}`
            : `Bearer ${secret}`;
        return this.post(`${c.url}/loki/api/v1/push`, JSON.stringify({ streams: [...streams.values()] }), headers);
      }
      case 'otlp': {
        const attr = (k: string, v: unknown) =>
          typeof v === 'number' ? { key: k, value: { doubleValue: v } } : { key: k, value: { stringValue: String(v) } };
        const records = rows.map((r) => ({
          timeUnixNano: `${BigInt(new Date(r.at as string).getTime()) * 1_000_000n}`,
          severityNumber: SEVERITY[r.level as string] ?? 9,
          severityText: String(r.level).toUpperCase(),
          body: { stringValue: String(r.message ?? `${r.method ?? ''} ${r.path ?? r.event} ${r.status ?? ''}`.trim()) },
          ...(r.trace_id ? { traceId: r.trace_id } : {}),
          attributes: Object.entries(flat(r))
            .filter(([, v]) => v !== null && v !== undefined && v !== '')
            .map(([k, v]) => attr(`bauta.${k}`, v)),
        }));
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (secret)
          headers[c.header ?? 'authorization'] = c.header && c.header !== 'authorization' ? secret : `Bearer ${secret}`;
        return this.post(
          `${c.url}/v1/logs`,
          JSON.stringify({
            resourceLogs: [
              {
                resource: { attributes: [attr('service.name', 'bauta')] },
                scopeLogs: [{ scope: { name: 'bauta' }, logRecords: records }],
              },
            ],
          }),
          headers,
        );
      }
      case 's3': {
        const client = new S3Client({
          endpoint: c.endpoint,
          region: c.region,
          bucket: c.bucket,
          accessKeyId: c.access_key_id,
          secretAccessKey: secret,
          forcePathStyle: true,
          fetch: this.fetch,
        });
        const first = new Date(rows[0].at as string);
        const p = (n: number) => String(n).padStart(2, '0');
        const key = `${c.prefix}${first.getUTCFullYear()}/${p(first.getUTCMonth() + 1)}/${p(first.getUTCDate())}/${p(first.getUTCHours())}${p(first.getUTCMinutes())}-${rows[0].id ?? 'test'}-${randomBytes(3).toString('hex')}.ndjson.gz`;
        await client.put(key, gzipSync(rows.map((r) => JSON.stringify(r)).join('\n') + '\n'), 'application/gzip');
        return;
      }
    }
  }
}

/** A log row as flat key/values (data merged in). */
function flat(r: Record<string, unknown>): Record<string, unknown> {
  const { data, ...rest } = r;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rest))
    if (v !== null && v !== undefined) out[k] = v instanceof Date ? v.toISOString() : v;
  for (const [k, v] of Object.entries((data as Record<string, unknown>) ?? {}))
    out[`data.${k}`] = typeof v === 'object' ? JSON.stringify(v) : v;
  return out;
}
