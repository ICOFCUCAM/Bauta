import { createHash, createHmac } from 'node:crypto';
import type { Config } from '../config.js';
import type { Claims, Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { createBackend, FsBackend, type ObjectBackend } from './backends.js';
import type { ChangeEvent, StorageEngine } from './engine.js';
import type { UploadStore } from './uploads.js';

/**
 * Storage background work (design 06): lifecycle rules, replication to a second object store, and
 * CDN purges. Queues live in PostgreSQL and rows are claimed with FOR UPDATE SKIP LOCKED, so with
 * several servers each item is handled once; lifecycle passes run on one server at a time
 * (advisory lock).
 */

const SERVICE: Claims = { role: 'service_role', actor: 'storage-lifecycle' };
const LIFECYCLE_LOCK = 0x53544c43; // "STLC"
const backoff = (attempts: number) => Math.min(5 * 2 ** attempts, 3600);

type Log = { warn: (m: string) => void; info: (m: string) => void };

// ------------------------------------------------------------------------ lifecycle rules

export interface LifecycleRule {
  id: string;
  bucket_id: string;
  name: string;
  prefix: string;
  action: 'delete' | 'move' | 'expire_versions';
  target_bucket: string | null;
  after_days: number;
  enabled: boolean;
}

export interface RuleResult {
  matched: number;
  done: number;
  /** Skipped: locked by retention, or a move whose destination exists. */
  skipped: number;
  errors: string[];
  sample: string[];
}

const BATCH = 1000;

export class LifecycleRunner {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;

  constructor(
    private db: Database,
    private engine: StorageEngine,
    private uploads: UploadStore,
    private intervalSec: number,
    private log: Log,
  ) {}

  start() {
    this.timer = setInterval(() => void this.runAll(), this.intervalSec * 1000);
    this.timer.unref();
  }

  async stop() {
    clearInterval(this.timer);
    await this.running;
  }

  /** What a rule would change now (nothing is changed). */
  async preview(rule: LifecycleRule): Promise<RuleResult> {
    return this.apply(rule, true);
  }

  async runAll(): Promise<{ ran: boolean; results: Record<string, RuleResult> }> {
    if (this.running) {
      await this.running;
      return { ran: false, results: {} };
    }
    const results: Record<string, RuleResult> = {};
    let ran = false;
    this.running = (async () => {
      const lock = await this.db.pool.connect();
      try {
        const got = (await lock.query(`SELECT pg_try_advisory_lock($1) AS ok`, [LIFECYCLE_LOCK])).rows[0].ok;
        if (!got) return;
        ran = true;
        try {
          const rules = (
            await this.db.query<LifecycleRule>(
              `SELECT * FROM storage.lifecycle_rules WHERE enabled ORDER BY created_at`,
            )
          ).rows;
          for (const rule of rules) {
            const r = await this.apply(rule, false).catch((e): RuleResult => ({
              matched: 0,
              done: 0,
              skipped: 0,
              errors: [(e as Error).message],
              sample: [],
            }));
            results[rule.id] = r;
            await this.db.query(
              `UPDATE storage.lifecycle_rules SET last_run_at = now(), last_result = $2 WHERE id = $1`,
              [rule.id, r],
            );
          }
          const pruned = await this.pruneVersions();
          if (pruned) this.log.info(`storage: removed ${pruned} versions over their bucket's max_versions`);
          const expired = await this.uploads.cleanup();
          if (expired) this.log.info(`storage: removed ${expired} expired uploads`);
        } finally {
          await lock.query(`SELECT pg_advisory_unlock($1)`, [LIFECYCLE_LOCK]).catch(() => {});
        }
      } catch (e) {
        this.log.warn(`storage lifecycle: ${(e as Error).message}`);
      } finally {
        lock.release();
      }
    })();
    try {
      await this.running;
    } finally {
      this.running = undefined;
    }
    return { ran, results };
  }

  /**
   * Buckets with max_versions keep at most that many previous versions of each object: the oldest
   * unlocked ones beyond it are deleted (M6.9). Locked versions are kept, and count.
   */
  async pruneVersions(): Promise<number> {
    const rows = (
      await this.db.query<{ id: string }>(
        `SELECT v.id FROM (
           SELECT v.id, v.legal_hold, v.retain_until, b.max_versions,
                  row_number() OVER (PARTITION BY v.bucket_id, v.name ORDER BY v.version DESC, v.replaced_at DESC) AS n
             FROM storage.object_versions v JOIN storage.buckets b ON b.id = v.bucket_id
            WHERE b.max_versions IS NOT NULL) v
          WHERE v.n > v.max_versions AND NOT v.legal_hold AND (v.retain_until IS NULL OR v.retain_until <= now())
          LIMIT ${BATCH}`,
      )
    ).rows;
    let n = 0;
    for (const { id } of rows) if (await this.engine.deleteVersion(id).catch(() => null)) n++;
    return n;
  }

  private async apply(rule: LifecycleRule, dryRun: boolean): Promise<RuleResult> {
    const r: RuleResult = { matched: 0, done: 0, skipped: 0, errors: [], sample: [] };
    if (rule.action === 'expire_versions') {
      const rows = (
        await this.db.query<{ id: string; name: string; bucket_id: string }>(
          `SELECT id, name, bucket_id FROM storage.object_versions
            WHERE bucket_id = $1 AND starts_with(name, $2) AND replaced_at < now() - make_interval(days => $3)
              AND NOT legal_hold AND (retain_until IS NULL OR retain_until <= now())
            ORDER BY replaced_at LIMIT ${BATCH}`,
          [rule.bucket_id, rule.prefix, rule.after_days],
        )
      ).rows;
      r.matched = rows.length;
      r.sample = rows.slice(0, 10).map((v) => v.name);
      if (dryRun) return r;
      for (const v of rows) {
        // Locked versions were left out above; one locked meanwhile is refused by the database.
        try {
          if (await this.engine.deleteVersion(v.id)) r.done++;
        } catch (e) {
          r.skipped++;
          if (r.errors.length < 10) r.errors.push(`${v.name}: ${(e as Error).message}`);
        }
      }
      return r;
    }
    const rows = (
      await this.db.query<{ name: string }>(
        `SELECT name FROM storage.objects
          WHERE bucket_id = $1 AND starts_with(name, $2) AND updated_at < now() - make_interval(days => $3)
            AND NOT legal_hold AND (retain_until IS NULL OR retain_until <= now())
          ORDER BY updated_at LIMIT ${BATCH}`,
        [rule.bucket_id, rule.prefix, rule.after_days],
      )
    ).rows;
    r.matched = rows.length;
    r.sample = rows.slice(0, 10).map((o) => o.name);
    if (dryRun) return r;
    for (const { name } of rows) {
      try {
        if (rule.action === 'delete') await this.engine.remove(SERVICE, rule.bucket_id, [name]);
        else await this.engine.move(SERVICE, rule.bucket_id, name, rule.target_bucket!, name);
        r.done++;
      } catch (e) {
        if (e instanceof ApiError && (e.status === 409 || e.status === 423 || e.status === 413)) r.skipped++;
        else if (r.errors.length < 10) r.errors.push(`${name}: ${(e as Error).message}`);
      }
    }
    return r;
  }
}

// ------------------------------------------------------------------------ replication

export function replicaBackend(cfg: Config): ObjectBackend | null {
  const r = cfg.storage.replica;
  if (!r) return null;
  if (r.backend === 'fs') return new FsBackend(r.dir);
  return createBackend({
    ...cfg,
    storage: { ...cfg.storage, backend: 's3', s3: { ...r, sse: undefined, sseKmsKeyId: undefined } },
  });
}

/**
 * Copies every change in buckets with `replicate` to the replica store, as stored (encrypted
 * files stay encrypted). Version files are replicated when they are written, and kept.
 */
export class ReplicationWorker {
  private timer?: NodeJS.Timeout;

  constructor(
    private db: Database,
    private primary: ObjectBackend,
    readonly replica: ObjectBackend,
    private log: Log,
  ) {}

  /** Engine listener: queue the change. */
  async enqueue(e: ChangeEvent) {
    if (!e.bucket.replicate) return;
    const rows: [string, string][] = [];
    if (e.added) rows.push([e.added, 'put']);
    if (e.deleted) rows.push([e.deleted, 'delete']);
    for (const [id, op] of rows)
      await this.db.query(`INSERT INTO storage.replication_queue (bucket_id, blob_id, op) VALUES ($1, $2, $3)`, [
        e.bucket.id,
        id,
        op,
      ]);
    void this.drain();
  }

  start() {
    this.timer = setInterval(() => void this.drain(), 2000);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
  }

  private running?: Promise<number>;

  /** Process due items until none are left (waiting for a pass already under way). */
  async drain(): Promise<number> {
    while (this.running) await this.running;
    this.running = (async () => {
      let total = 0;
      try {
        for (;;) {
          const n = await this.batch();
          total += n;
          if (n === 0) break;
        }
      } catch (e) {
        this.log.warn(`storage replication: ${(e as Error).message}`);
      }
      return total;
    })();
    try {
      return await this.running;
    } finally {
      this.running = undefined;
    }
  }

  private async batch(): Promise<number> {
    const c = await this.db.pool.connect();
    try {
      await c.query('BEGIN');
      const rows = (
        await c.query<{ id: string; bucket_id: string; blob_id: string; op: 'put' | 'delete'; attempts: number }>(
          `SELECT id, bucket_id, blob_id, op, attempts FROM storage.replication_queue WHERE next_at <= now()
            ORDER BY id LIMIT 20 FOR UPDATE SKIP LOCKED`,
        )
      ).rows;
      for (const r of rows) {
        try {
          if (r.op === 'put') {
            const s = await this.primary.get(r.bucket_id, r.blob_id);
            // Deleted since (and not kept): nothing to copy.
            if (s) await this.replica.putStream(r.bucket_id, r.blob_id, s, 'application/octet-stream');
          } else {
            await this.replica.delete(r.bucket_id, r.blob_id);
          }
          await c.query(`DELETE FROM storage.replication_queue WHERE id = $1`, [r.id]);
        } catch (e) {
          await c.query(
            `UPDATE storage.replication_queue SET attempts = attempts + 1, last_error = $2,
                    next_at = now() + make_interval(secs => $3) WHERE id = $1`,
            [r.id, (e as Error).message.slice(0, 500), backoff(r.attempts)],
          );
        }
      }
      await c.query('COMMIT');
      return rows.length;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  async status() {
    const q = (
      await this.db.query(
        `SELECT count(*)::int AS pending, count(*) FILTER (WHERE attempts > 0)::int AS failing,
                min(created_at) AS oldest, (array_agg(last_error ORDER BY id DESC) FILTER (WHERE last_error IS NOT NULL))[1] AS last_error
           FROM storage.replication_queue`,
      )
    ).rows[0];
    return { replica: this.replica.description, ...q };
  }

  /** Queue every current file and version of replicated buckets (first sync, or after an outage). */
  async resync(): Promise<number> {
    const r = await this.db.query(
      `INSERT INTO storage.replication_queue (bucket_id, blob_id, op)
       SELECT o.bucket_id, o.id, 'put' FROM storage.objects o JOIN storage.buckets b ON b.id = o.bucket_id WHERE b.replicate
       UNION ALL
       SELECT v.bucket_id, v.id, 'put' FROM storage.object_versions v JOIN storage.buckets b ON b.id = v.bucket_id WHERE b.replicate`,
    );
    void this.drain();
    return r.rowCount ?? 0;
  }
}

// ------------------------------------------------------------------------ CDN

/** Cache tag for an object name: stable across overwrites, so a purge reaches every variant. */
export const objectTag = (bucket: string, name: string) =>
  `object-${createHash('sha256').update(`${bucket}/${name}`).digest('hex').slice(0, 24)}`;
export const bucketTag = (bucket: string) => `bucket-${bucket}`;

const enc = (name: string) => name.split('/').map(encodeURIComponent).join('/');

/**
 * Tells the CDN in front of BautaBase to drop cached copies of a public object when it changes.
 * Providers: Cloudflare (purge by URL), Fastly (surrogate keys), Bunny (URL, with wildcard for
 * image variants), or a signed webhook for anything else.
 */
export class CdnPurger {
  private timer?: NodeJS.Timeout;

  constructor(
    private db: Database,
    private cdn: Config['storage']['cdn'],
    private log: Log,
  ) {}

  get enabled() {
    return this.cdn.provider !== 'none' && !!this.cdn.url;
  }

  async enqueue(e: ChangeEvent) {
    if (!this.enabled || !e.bucket.public) return;
    const base = this.cdn.url!;
    const urls = [`${base}/storage/v1/object/public/${e.bucket.id}/${enc(e.name)}`];
    const prefixes = [`${base}/storage/v1/render/image/public/${e.bucket.id}/${enc(e.name)}`];
    await this.db.query(`INSERT INTO storage.cdn_purges (urls, tags) VALUES ($1, $2)`, [
      [...urls, ...prefixes.map((p) => `${p}*`)],
      [objectTag(e.bucket.id, e.name)],
    ]);
    void this.drain();
  }

  /** Purge a whole bucket (e.g. after changing its cache settings). */
  async purgeBucket(bucket: string) {
    if (!this.enabled) return;
    const base = this.cdn.url!;
    await this.db.query(`INSERT INTO storage.cdn_purges (urls, tags) VALUES ($1, $2)`, [
      [`${base}/storage/v1/object/public/${bucket}/*`, `${base}/storage/v1/render/image/public/${bucket}/*`],
      [bucketTag(bucket)],
    ]);
    void this.drain();
  }

  start() {
    this.timer = setInterval(() => void this.drain(), 3000);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
  }

  private running?: Promise<void>;

  /** Send due purges (waiting for a pass already under way). */
  async drain(): Promise<void> {
    if (!this.enabled) return;
    while (this.running) await this.running;
    this.running = this.pass();
    try {
      await this.running;
    } finally {
      this.running = undefined;
    }
  }

  private async pass() {
    const c = await this.db.pool.connect();
    try {
      await c.query('BEGIN');
      // Several changes are sent in one purge request.
      const rows = (
        await c.query<{ id: string; urls: string[]; tags: string[]; attempts: number }>(
          `SELECT id, urls, tags, attempts FROM storage.cdn_purges WHERE next_at <= now() ORDER BY id LIMIT 15
             FOR UPDATE SKIP LOCKED`,
        )
      ).rows;
      if (rows.length) {
        try {
          await this.send([...new Set(rows.flatMap((r) => r.urls))], [...new Set(rows.flatMap((r) => r.tags))]);
          await c.query(`DELETE FROM storage.cdn_purges WHERE id = ANY($1)`, [rows.map((r) => r.id)]);
        } catch (e) {
          await c.query(
            `UPDATE storage.cdn_purges SET attempts = attempts + 1, last_error = $2,
                    next_at = now() + make_interval(secs => $3) WHERE id = ANY($1)`,
            [
              rows.map((r) => r.id),
              (e as Error).message.slice(0, 500),
              backoff(Math.max(...rows.map((r) => r.attempts))),
            ],
          );
          this.log.warn(`CDN purge failed (will retry): ${(e as Error).message}`);
        }
      }
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      this.log.warn(`CDN purge: ${(e as Error).message}`);
    } finally {
      c.release();
    }
  }

  private async send(urls: string[], tags: string[]) {
    const exact = urls.filter((u) => !u.endsWith('*'));
    const post = async (url: string, headers: Record<string, string>, body?: unknown) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`${this.cdn.provider} answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    };
    const { provider, token, zone, apiUrl } = this.cdn;
    switch (provider) {
      case 'cloudflare':
        // Purge by URL (all plans); at most 30 per request.
        for (let i = 0; i < exact.length; i += 30)
          await post(
            `${apiUrl ?? 'https://api.cloudflare.com/client/v4'}/zones/${zone}/purge_cache`,
            {
              authorization: `Bearer ${token}`,
            },
            { files: exact.slice(i, i + 30) },
          );
        return;
      case 'fastly':
        await post(
          `${apiUrl ?? 'https://api.fastly.com'}/service/${zone}/purge`,
          { 'fastly-key': token! },
          {
            surrogate_keys: tags,
          },
        );
        return;
      case 'bunny':
        for (const u of urls)
          await post(`${apiUrl ?? 'https://api.bunny.net'}/purge?url=${encodeURIComponent(u)}`, { accesskey: token! });
        return;
      case 'webhook': {
        const body = JSON.stringify({
          type: 'storage.purge',
          urls: exact,
          prefixes: urls.filter((u) => u.endsWith('*')).map((u) => u.slice(0, -1)),
          tags,
        });
        const ts = Math.floor(Date.now() / 1000);
        const headers: Record<string, string> = { 'x-bauta-timestamp': String(ts) };
        if (token)
          headers['x-bauta-signature'] = `v1=${createHmac('sha256', token).update(`${ts}.${body}`).digest('hex')}`;
        const res = await fetch(apiUrl!, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body,
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`purge webhook answered ${res.status}`);
        return;
      }
    }
  }

  async status() {
    return {
      provider: this.cdn.provider,
      url: this.cdn.url ?? null,
      ...(
        await this.db.query(
          `SELECT count(*)::int AS pending, count(*) FILTER (WHERE attempts > 0)::int AS failing,
                  (array_agg(last_error ORDER BY id DESC) FILTER (WHERE last_error IS NOT NULL))[1] AS last_error
             FROM storage.cdn_purges`,
        )
      ).rows[0],
    };
  }
}
