import type { Database } from '../db/index.js';

/**
 * Counters shared by every server (design 03). Checks are synchronous and local: each server
 * counts in fixed windows and adds what it last learned from the others. Every sync it sends its
 * new counts to the shared store in one batch and gets the totals back.
 */

export interface Delta {
  key: string;
  windowStart: number;
  windowMs: number;
  delta: number;
}

export interface CounterBackend {
  readonly name: 'memory' | 'postgres' | 'redis';
  /** Add the deltas (0 just reads); return the new totals, keyed by `${key}@${windowStart}`. */
  push(deltas: Delta[]): Promise<Map<string, number>>;
  /** Forget a counter's current window everywhere. */
  reset(items: { key: string; windowStart: number }[]): Promise<void>;
  /** Remove windows that ended. */
  cleanup(): Promise<void>;
  close(): Promise<void>;
}

const id = (key: string, windowStart: number) => `${key}@${windowStart}`;

interface Entry {
  key: string;
  windowStart: number;
  windowMs: number;
  /** Total in the store as of the last sync (this server's earlier counts included). */
  total: number;
  /** Counted here since the last sync. */
  pending: number;
  /** Being sent right now. */
  inflight: number;
  /** Last read or counted here: for 30 seconds after, every sync refreshes its total. */
  usedAt: number;
}

/** How long a counter keeps being refreshed after it was last used on this server. */
const REFRESH_MS = 30_000;

export class SharedCounters {
  private entries = new Map<string, Entry>();
  private resets: { key: string; windowStart: number }[] = [];
  private timer?: NodeJS.Timeout;
  private syncing = false;
  /** The latest sync failure, if the last sync failed. */
  lastError: { message: string; since: number } | null = null;
  syncFailures = 0;
  lastSyncAt = 0;

  constructor(
    readonly backend: CounterBackend,
    private syncMs: number,
    private log: (msg: string) => void = () => {},
  ) {}

  get store() {
    return this.backend.name;
  }

  private entry(key: string, windowMs: number, now: number): Entry {
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const k = id(key, windowStart);
    let e = this.entries.get(k);
    if (!e) {
      e = { key, windowStart, windowMs, total: 0, pending: 0, inflight: 0, usedAt: now };
      this.entries.set(k, e);
      if (this.entries.size > 200_000) this.dropEnded(now, true);
    }
    return e;
  }

  /** Count `by` for `key` in its current window; returns the estimated total and ms until the window ends. */
  hit(key: string, windowMs: number, by = 1, now = Date.now()): { count: number; resetMs: number } {
    const e = this.entry(key, windowMs, now);
    e.pending += by;
    e.usedAt = now;
    return { count: e.total + e.inflight + e.pending, resetMs: e.windowStart + windowMs - now };
  }

  /**
   * The estimated total for `key` in its current window, without counting. A counter in use is
   * kept fresh: syncs fetch what the other servers counted.
   */
  peek(key: string, windowMs: number, now = Date.now()): { count: number; resetMs: number } {
    const e = this.entry(key, windowMs, now);
    e.usedAt = now;
    return { count: e.total + e.inflight + e.pending, resetMs: e.windowStart + windowMs - now };
  }

  /** Start the counter over, on every server. */
  reset(key: string, windowMs: number, now = Date.now()) {
    const windowStart = Math.floor(now / windowMs) * windowMs;
    this.entries.delete(id(key, windowStart));
    if (this.backend.name !== 'memory') this.resets.push({ key, windowStart });
    else void this.backend.reset([{ key, windowStart }]);
  }

  private dropEnded(now: number, force = false) {
    for (const [k, e] of this.entries) {
      if (
        e.windowStart + e.windowMs < now ||
        (force && e.pending === 0 && e.inflight === 0 && now - e.usedAt > REFRESH_MS)
      )
        this.entries.delete(k);
    }
  }

  /** Send this server's new counts and resets; learn the totals. On failure, counting stays local. */
  async sync(now = Date.now()) {
    if (this.syncing) return;
    this.syncing = true;
    const deltas: Delta[] = [];
    const sent: Entry[] = [];
    for (const e of this.entries.values()) {
      if ((e.pending > 0 || now - e.usedAt < REFRESH_MS) && e.windowStart + e.windowMs > now) {
        e.inflight = e.pending;
        e.pending = 0;
        deltas.push({ key: e.key, windowStart: e.windowStart, windowMs: e.windowMs, delta: e.inflight });
        sent.push(e);
      }
    }
    const resets = this.resets.splice(0);
    try {
      if (resets.length) await this.backend.reset(resets);
      if (deltas.length) {
        const totals = await this.backend.push(deltas);
        for (const e of sent) {
          const t = totals.get(id(e.key, e.windowStart));
          e.total = t ?? e.total + e.inflight;
          e.inflight = 0;
        }
      }
      this.lastSyncAt = now;
      if (this.lastError) this.log(`sentinel: counter sync recovered (${this.backend.name})`);
      this.lastError = null;
    } catch (err) {
      // Keep counting here: the counts are sent with the next successful sync.
      for (const e of sent) {
        e.pending += e.inflight;
        e.inflight = 0;
      }
      this.resets.unshift(...resets);
      this.syncFailures++;
      if (!this.lastError) {
        this.lastError = { message: (err as Error).message, since: now };
        this.log(`sentinel: counter sync failed (${this.backend.name}): ${(err as Error).message}`);
      } else this.lastError.message = (err as Error).message;
    } finally {
      this.dropEnded(now);
      this.syncing = false;
    }
  }

  start() {
    if (this.backend.name === 'memory') return;
    this.timer = setInterval(() => void this.sync(), this.syncMs);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    await this.sync().catch(() => {});
    await this.backend.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------- backends

/** One server only: the totals are this server's own counts. */
export class MemoryBackend implements CounterBackend {
  readonly name = 'memory' as const;
  private counts = new Map<string, number>();
  async push(deltas: Delta[]) {
    const out = new Map<string, number>();
    for (const d of deltas) {
      const k = id(d.key, d.windowStart);
      const n = (this.counts.get(k) ?? 0) + d.delta;
      this.counts.set(k, n);
      out.set(k, n);
    }
    return out;
  }
  async reset(items: { key: string; windowStart: number }[]) {
    for (const i of items) this.counts.delete(id(i.key, i.windowStart));
  }
  async cleanup() {
    this.counts.clear();
  }
  async close() {}
}

/** Shared through an UNLOGGED table: one upsert per sync per server. */
export class PostgresBackend implements CounterBackend {
  readonly name = 'postgres' as const;
  constructor(private db: Database) {}

  async push(all: Delta[]) {
    const out = new Map<string, number>();
    const reads = all.filter((d) => d.delta === 0);
    if (reads.length) {
      // Only refreshing: read, don't write.
      const r = await this.db.query(
        `SELECT c.key, c.window_start, c.count FROM sentinel.counters c
           JOIN unnest($1::text[], $2::bigint[]) AS x(key, window_start) USING (key, window_start)`,
        [reads.map((d) => d.key), reads.map((d) => d.windowStart)],
      );
      for (const d of reads) out.set(id(d.key, d.windowStart), 0);
      for (const x of r.rows) out.set(id(x.key, Number(x.window_start)), Number(x.count));
    }
    const deltas = all.filter((d) => d.delta !== 0);
    if (!deltas.length) return out;
    const r = await this.db.query(
      `INSERT INTO sentinel.counters AS c (key, window_start, window_ms, count)
       SELECT key, window_start, window_ms, delta
         FROM jsonb_to_recordset($1::jsonb) AS x(key text, window_start bigint, window_ms int, delta bigint)
       ON CONFLICT (key, window_start) DO UPDATE SET count = c.count + EXCLUDED.count
       RETURNING key, window_start, count`,
      [
        JSON.stringify(
          deltas.map((d) => ({ key: d.key, window_start: d.windowStart, window_ms: d.windowMs, delta: d.delta })),
        ),
      ],
    );
    for (const x of r.rows) out.set(id(x.key, Number(x.window_start)), Number(x.count));
    return out;
  }

  async reset(items: { key: string; windowStart: number }[]) {
    await this.db.query(`DELETE FROM sentinel.counters WHERE key = ANY($1::text[])`, [
      [...new Set(items.map((i) => i.key))],
    ]);
  }

  async cleanup() {
    await this.db.query(
      `DELETE FROM sentinel.counters WHERE window_start + window_ms < (extract(epoch FROM now()) * 1000)::bigint - 60000`,
    );
  }

  async close() {}
}

/** Shared through Redis: INCRBY and PEXPIREAT in one pipeline per sync. */
export class RedisBackend implements CounterBackend {
  readonly name = 'redis' as const;
  private constructor(
    private client: import('redis').RedisClientType,
    private prefix: string,
  ) {}

  /** `prefix` keeps projects that share a Redis apart (the database name by default). */
  static async connect(
    url: string,
    prefix: string,
    log: (msg: string) => void,
    timeoutMs = 10_000,
  ): Promise<RedisBackend> {
    const { createClient } = await import('redis');
    const client = createClient({
      url,
      socket: { connectTimeout: 5000, reconnectStrategy: (n) => Math.min(30_000, 100 * 2 ** n) },
      // Fail fast while disconnected, so a sync errors (and counting stays local) instead of hanging.
      disableOfflineQueue: true,
    }) as import('redis').RedisClientType;
    let reported = false;
    client.on('error', (e: Error) => {
      if (!reported) log(`sentinel: redis error: ${e.message}`);
      reported = true;
    });
    client.on('ready', () => {
      reported = false;
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        client.connect(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs / 1000} seconds`)), timeoutMs);
        }),
      ]);
    } catch (e) {
      // Stop the reconnect loop, or it would keep the process alive.
      client.destroy();
      throw new Error(`Cannot reach REDIS_URL (SENTINEL_STORE=redis): ${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
    return new RedisBackend(client, prefix);
  }

  private k(key: string, windowStart: number) {
    return `stopalava:${this.prefix}:counter:${key}:${windowStart}`;
  }

  async push(deltas: Delta[]) {
    // INCRBY for new counts, GET for refreshes; two replies per counter keep the indexes simple.
    const m = this.client.multi();
    for (const d of deltas) {
      const k = this.k(d.key, d.windowStart);
      if (d.delta === 0) m.get(k).get(k);
      else m.incrBy(k, d.delta).pExpireAt(k, d.windowStart + d.windowMs + 60_000);
    }
    const replies = await m.exec();
    const out = new Map<string, number>();
    deltas.forEach((d, i) => out.set(id(d.key, d.windowStart), Number(replies[i * 2] ?? 0)));
    return out;
  }

  async reset(items: { key: string; windowStart: number }[]) {
    if (items.length) await this.client.del(items.map((i) => this.k(i.key, i.windowStart)));
  }

  async cleanup() {
    /* keys expire by themselves */
  }

  async close() {
    await this.client.close().catch(() => this.client.destroy());
  }
}
