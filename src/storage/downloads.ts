import type { Config } from '../config.js';
import type { Claims, Database } from '../db/index.js';
import type { Sentinel } from '../sentinel/index.js';

/**
 * Download records and mass-download detection.
 *
 * Buckets opt in with `download_log`: every download of one of their objects (REST, signed and
 * public URLs, the S3 API) is recorded in bauta.storage_downloads with who downloaded it (user id
 * and role), the object, the bytes sent, the IP and the time. Rows are buffered and written in
 * batches, and kept STORAGE_DOWNLOAD_RETENTION_DAYS.
 *
 * Separately, and in every bucket, Sentinel counts each user's downloads (by IP when there is no
 * user) in a shared window: reaching SENTINEL_MASS_DOWNLOAD_THRESHOLD within
 * SENTINEL_MASS_DOWNLOAD_WINDOW seconds raises one `mass_download` event per window. Service-role
 * downloads (backups, Studio, server code) are not counted.
 */

export type DownloadVia = 'api' | 'signed' | 'public' | 's3';

interface Entry {
  at: Date;
  bucket_id: string;
  name: string;
  object_id: string;
  user_id: string | null;
  role: string | null;
  via: DownloadVia;
  bytes: number;
  ip: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FLAG_TTL_MS = 10_000;

export class DownloadLog {
  private buffer: Entry[] = [];
  private flags = new Map<string, { on: boolean; at: number }>();
  private timer?: NodeJS.Timeout;
  private maintenance?: NodeJS.Timeout;
  private flushing?: Promise<void>;
  /** Downloads whose bucket setting is still being looked up. */
  private pending = new Set<Promise<void>>();

  constructor(
    private db: Database,
    private cfg: Config,
    private sentinel: Sentinel,
    private warn: (m: string) => void,
  ) {}

  start() {
    this.timer = setInterval(() => void this.flush(), 2000);
    this.timer.unref();
    const tick = () => void this.housekeeping().catch((e) => this.warn(`download records clean-up: ${e.message}`));
    this.maintenance = setInterval(tick, 3600_000);
    this.maintenance.unref();
  }

  async stop() {
    clearInterval(this.timer);
    clearInterval(this.maintenance);
    await this.flush();
  }

  /** A bucket's settings changed: read its download_log again. */
  forget(bucket: string) {
    this.flags.delete(bucket);
  }

  private async recorded(bucket: string): Promise<boolean> {
    const f = this.flags.get(bucket);
    if (f && Date.now() - f.at < FLAG_TTL_MS) return f.on;
    const on =
      (
        await this.db.query<{ download_log: boolean }>(`SELECT download_log FROM storage.buckets WHERE id = $1`, [
          bucket,
        ])
      ).rows[0]?.download_log === true;
    if (this.flags.size > 10_000) this.flags.clear();
    this.flags.set(bucket, { on, at: Date.now() });
    return on;
  }

  /** An object is being sent (status 200 or 206; not HEAD or 304). Never throws. */
  observe(d: {
    bucket: string;
    name: string;
    objectId: string;
    claims?: Claims | null;
    ip?: string;
    via: DownloadVia;
    bytes: number;
  }) {
    const sub = d.claims?.sub && UUID.test(d.claims.sub) ? d.claims.sub : null;
    const role = d.claims?.role ?? null;
    this.countForSentinel(d, sub, role);
    const p = this.recorded(d.bucket)
      .then((on) => {
        if (!on) return;
        this.buffer.push({
          at: new Date(),
          bucket_id: d.bucket,
          name: d.name,
          object_id: d.objectId,
          user_id: sub,
          role,
          via: d.via,
          bytes: d.bytes,
          ip: d.ip ?? null,
        });
        if (this.buffer.length >= 500) void this.flush();
      })
      .catch((e) => this.warn(`download record not kept: ${(e as Error).message}`))
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  private countForSentinel(
    d: { bucket: string; name: string; ip?: string; via: DownloadVia },
    sub: string | null,
    role: string | null,
  ) {
    const s = this.cfg.sentinel;
    if (!s.enabled || s.massDownloadThreshold <= 0 || role === 'service_role') return;
    const who = sub ? `user:${sub}` : d.ip ? `ip:${d.ip}` : null;
    if (!who) return;
    const { count } = this.sentinel.counters.hit(`download:${who}`, s.massDownloadWindowSec * 1000);
    if (count !== s.massDownloadThreshold) return;
    this.sentinel.record({
      ip: d.ip ?? 'internal',
      kind: 'mass_download',
      severity: 3,
      method: 'GET',
      path: `/storage/v1/object/${d.bucket}/${d.name}`,
      detail: {
        user_id: sub,
        downloads: count,
        window_sec: s.massDownloadWindowSec,
        reason: `${count} downloads within ${s.massDownloadWindowSec} seconds`,
      },
    });
  }

  async flush(): Promise<void> {
    if (this.pending.size) await Promise.all(this.pending);
    if (this.flushing) await this.flushing;
    if (!this.buffer.length) return;
    const rows = this.buffer;
    this.buffer = [];
    this.flushing = (async () => {
      try {
        await this.db.query(
          `INSERT INTO bauta.storage_downloads (at, bucket_id, name, object_id, user_id, role, via, bytes, ip)
           SELECT at, bucket_id, name, object_id, user_id, role, via, bytes, ip
             FROM jsonb_to_recordset($1::jsonb) AS x(at timestamptz, bucket_id text, name text, object_id uuid,
                  user_id uuid, role text, via text, bytes bigint, ip inet)`,
          [JSON.stringify(rows)],
        );
      } catch (e) {
        this.warn(`download records: ${rows.length} entries not written: ${(e as Error).message}`);
      } finally {
        this.flushing = undefined;
      }
    })();
    return this.flushing;
  }

  async housekeeping() {
    await this.db.query(`DELETE FROM bauta.storage_downloads WHERE at < now() - make_interval(days => $1)`, [
      this.cfg.storage.downloadRetentionDays,
    ]);
  }

  /** Search the records, newest first. */
  async search(f: {
    bucket?: string;
    name?: string;
    user_id?: string;
    ip?: string;
    via?: string;
    since?: string;
    until?: string;
    limit?: number;
    before_id?: number;
  }) {
    await this.flush();
    const where: string[] = [];
    const vals: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      vals.push(v);
      where.push(sql.replace('?', `$${vals.length}`));
    };
    if (f.bucket) add('d.bucket_id = ?', f.bucket);
    if (f.name) add(`d.name ILIKE ?`, `%${f.name.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    if (f.user_id && UUID.test(f.user_id)) add('d.user_id = ?', f.user_id);
    if (f.ip) add('host(d.ip) = ?', f.ip);
    if (f.via && ['api', 'signed', 'public', 's3'].includes(f.via)) add('d.via = ?', f.via);
    if (f.since && Number.isFinite(Date.parse(f.since))) add('d.at >= ?', f.since);
    if (f.until && Number.isFinite(Date.parse(f.until))) add('d.at < ?', f.until);
    if (f.before_id && Number.isSafeInteger(f.before_id)) add('d.id < ?', f.before_id);
    const limit = Math.min(Math.max(f.limit || 100, 1), 1000);
    return (
      await this.db.query(
        `SELECT d.id, d.at, d.bucket_id, d.name, d.object_id, d.user_id, u.email, d.role, d.via, d.bytes,
                host(d.ip) AS ip
           FROM bauta.storage_downloads d LEFT JOIN auth.users u ON u.id = d.user_id
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY d.id DESC LIMIT ${limit}`,
        vals,
      )
    ).rows;
  }
}
