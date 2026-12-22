import { statfs } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import path from 'node:path';
import type { Database } from '../db/index.js';
import { realtimeAuthz, realtimeStats } from '../realtime/stats.js';

/**
 * Samples measurements every minute into bauta.metric_points (design 07):
 *  - per server: CPU, memory, event-loop delay, connection pool, disks, realtime and functions;
 *  - once per minute for the whole project (one server, advisory lock): database connections by
 *    state, waits on locks, transaction and cache rates, the longest running query, database size.
 * Counters (requests, messages) are stored as per-minute rates.
 */

type PoolerPool = {
  clients: { total: number; waiting: number };
  servers: { total: number; active: number };
  transactions: number;
  timeouts: number;
};

export interface SamplerSources {
  nodeId: string;
  dirs: Record<string, string>;
  realtime: () => { connections: number; subscriptions: number; maxConnections?: number };
  functions: () => { instances: number };
  /** The built-in pooler on this server, when it listens. */
  pooler?: () => {
    clients: number;
    pools: PoolerPool[];
  } | null;
}

const DB_LOCK = 0x4f42534d; // "OBSM"

export class MetricsSampler {
  private timer?: NodeJS.Timeout;
  private loop = monitorEventLoopDelay({ resolution: 20 });
  private lastCpu = process.cpuUsage();
  private lastAt = performance.now();
  private lastRealtime = { ...realtimeStats };
  private lastDb?: { at: number; commit: number; rollback: number; deadlocks: number };
  private lastPooler?: { transactions: number; timeouts: number };

  constructor(
    private db: Database,
    private src: SamplerSources,
    private warn: (m: string) => void,
  ) {}

  start() {
    this.loop.enable();
    this.timer = setInterval(
      () => void this.sample().catch((e) => this.warn(`metrics: ${(e as Error).message}`)),
      60_000,
    );
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.loop.disable();
  }

  /** Take a sample now (also used by tests and the support bundle). */
  async sample(): Promise<{ name: string; labels: Record<string, string>; value: number }[]> {
    const points: { name: string; labels: Record<string, string>; value: number }[] = [];
    const add = (name: string, value: number, labels: Record<string, string> = {}) => {
      if (Number.isFinite(value)) points.push({ name, labels, value });
    };
    const now = performance.now();
    const cpu = process.cpuUsage(this.lastCpu);
    const elapsedMs = Math.max(1, now - this.lastAt);
    add('process_cpu_percent', ((cpu.user + cpu.system) / 1000 / elapsedMs) * 100);
    this.lastCpu = process.cpuUsage();
    const mem = process.memoryUsage();
    add('process_memory_rss_bytes', mem.rss);
    add('process_heap_used_bytes', mem.heapUsed);
    add('event_loop_delay_p99_ms', this.loop.percentile(99) / 1e6);
    this.loop.reset();
    const pool = this.db.pool;
    add('db_pool_total', pool.totalCount);
    add('db_pool_idle', pool.idleCount);
    add('db_pool_waiting', pool.waitingCount);
    for (const [label, dir] of Object.entries(this.src.dirs)) {
      try {
        const fs = await statfs(path.resolve(dir));
        add('disk_free_bytes', fs.bavail * fs.bsize, { dir: label });
        add('disk_free_percent', (fs.bavail / fs.blocks) * 100, { dir: label });
      } catch {
        /* the folder may not exist yet */
      }
    }
    const rt = this.src.realtime();
    add('realtime_connections', rt.connections);
    add('realtime_subscriptions', rt.subscriptions);
    const perMin = (k: keyof typeof realtimeStats) => ((realtimeStats[k] - this.lastRealtime[k]) / elapsedMs) * 60_000;
    add('realtime_messages_in_per_min', perMin('messagesIn'));
    add('realtime_messages_out_per_min', perMin('messagesOut'));
    add('realtime_joins_per_min', perMin('joins'));
    add('realtime_errors_per_min', perMin('errors'));
    add('realtime_connects_per_min', perMin('connects'));
    add('realtime_changes_per_min', perMin('changes'));
    if (rt.maxConnections) add('realtime_connections_percent', (rt.connections / rt.maxConnections) * 100);
    // Private channel authorization: how many, how long (p95), how many refused, since the last sample.
    const authz = realtimeAuthz.durations.splice(0).sort((a, b) => a - b);
    add('realtime_authz_per_min', (authz.length / elapsedMs) * 60_000);
    if (authz.length) {
      add('realtime_authz_p95_ms', authz[Math.min(authz.length - 1, Math.floor(authz.length * 0.95))]);
      add('realtime_authz_avg_ms', authz.reduce((a, b) => a + b, 0) / authz.length);
    }
    add('realtime_authz_denied_per_min', (realtimeAuthz.denied / elapsedMs) * 60_000);
    realtimeAuthz.denied = 0;
    this.lastRealtime = { ...realtimeStats };
    add('function_instances', this.src.functions().instances);
    // The built-in pooler: clients, server connections and transactions (Reports → Database).
    const pl = this.src.pooler?.();
    if (pl) {
      const sum = (f: (p: PoolerPool) => number) => pl.pools.reduce((a, p) => a + f(p), 0);
      add('pooler_clients', pl.clients);
      add(
        'pooler_clients_waiting',
        sum((p) => p.clients.waiting),
      );
      add(
        'pooler_server_connections',
        sum((p) => p.servers.total),
      );
      add(
        'pooler_server_connections_active',
        sum((p) => p.servers.active),
      );
      const tx = sum((p) => p.transactions);
      const to = sum((p) => p.timeouts);
      if (this.lastPooler && tx >= this.lastPooler.transactions) {
        add('pooler_transactions_per_min', ((tx - this.lastPooler.transactions) / elapsedMs) * 60_000);
        add('pooler_wait_timeouts_per_min', ((to - this.lastPooler.timeouts) / elapsedMs) * 60_000);
      }
      this.lastPooler = { transactions: tx, timeouts: to };
    }
    this.lastAt = now;

    await this.write(points, this.src.nodeId);
    const project = await this.projectSample().catch((e) => {
      this.warn(`metrics: database sample failed: ${(e as Error).message}`);
      return [];
    });
    await this.write(project, 'project');
    return [...points, ...project];
  }

  private async write(points: { name: string; labels: Record<string, string>; value: number }[], node: string) {
    if (!points.length) return;
    await this.db.query(
      `INSERT INTO bauta.metric_points (node, name, labels, value)
       SELECT $1, name, labels, value FROM jsonb_to_recordset($2::jsonb) AS x(name text, labels jsonb, value double precision)`,
      [node, JSON.stringify(points)],
    );
  }

  /** Project-wide database measurements, by one server per minute. */
  private async projectSample() {
    const c = await this.db.pool.connect();
    const out: { name: string; labels: Record<string, string>; value: number }[] = [];
    try {
      await c.query('BEGIN');
      const got = (await c.query(`SELECT pg_try_advisory_xact_lock($1) AS ok`, [DB_LOCK])).rows[0].ok;
      const recent = (
        await c.query(
          `SELECT 1 FROM bauta.metric_points WHERE node = 'project' AND at > now() - interval '50 seconds' LIMIT 1`,
        )
      ).rowCount;
      if (!got || recent) {
        await c.query('ROLLBACK');
        return out;
      }
      const add = (name: string, value: unknown, labels: Record<string, string> = {}) => {
        const v = Number(value);
        if (Number.isFinite(v)) out.push({ name, labels, value: v });
      };
      const states = await c.query<{ state: string; n: number }>(
        `SELECT coalesce(state, 'background') AS state, count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() GROUP BY 1`,
      );
      let total = 0;
      for (const r of states.rows) {
        add('db_connections', r.n, { state: r.state });
        total += r.n;
      }
      add('db_connections_total', total);
      // Who holds the connections (Supabase's "connections by role"): the 15 largest role and
      // application pairs, the rest summed, so the number of series stays small.
      const who = await c.query<{ role: string; app: string; n: number }>(
        `SELECT coalesce(usename, '(system)') AS role, left(coalesce(nullif(application_name, ''), '(none)'), 40) AS app,
                count(*)::int AS n
           FROM pg_stat_activity WHERE datname = current_database() GROUP BY 1, 2 ORDER BY 3 DESC`,
      );
      for (const [i, r] of who.rows.entries())
        if (i < 15) add('db_connections_by_client', r.n, { role: r.role, app: r.app });
      const rest = who.rows.slice(15).reduce((a, r) => a + r.n, 0);
      if (rest) add('db_connections_by_client', rest, { role: '(other)', app: '(other)' });
      const max = (await c.query(`SELECT current_setting('max_connections')::int AS n`)).rows[0].n;
      add('db_connections_max', max);
      add(
        'db_connections_percent',
        (100 * Number((await c.query(`SELECT count(*)::int AS n FROM pg_stat_activity`)).rows[0].n)) / max,
      );
      add('db_lock_waits', (await c.query(`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`)).rows[0].n);
      add(
        'db_longest_query_seconds',
        (
          await c.query(
            `SELECT coalesce(max(extract(epoch FROM now() - query_start)), 0) AS s FROM pg_stat_activity
              WHERE state = 'active' AND pid <> pg_backend_pid() AND datname = current_database()`,
          )
        ).rows[0].s,
      );
      const d = (
        await c.query(
          `SELECT xact_commit, xact_rollback, deadlocks, blks_hit, blks_read, pg_database_size(current_database()) AS size
             FROM pg_stat_database WHERE datname = current_database()`,
        )
      ).rows[0];
      add('db_size_bytes', d.size);
      add('db_cache_hit_percent', (100 * Number(d.blks_hit)) / Math.max(1, Number(d.blks_hit) + Number(d.blks_read)));
      const at = Date.now();
      if (this.lastDb) {
        const min = Math.max(1, (at - this.lastDb.at) / 60_000);
        add('db_commits_per_min', (Number(d.xact_commit) - this.lastDb.commit) / min);
        add('db_rollbacks_per_min', (Number(d.xact_rollback) - this.lastDb.rollback) / min);
        add('db_deadlocks_per_min', (Number(d.deadlocks) - this.lastDb.deadlocks) / min);
      }
      this.lastDb = {
        at,
        commit: Number(d.xact_commit),
        rollback: Number(d.xact_rollback),
        deadlocks: Number(d.deadlocks),
      };
      const st = (
        await c.query(
          `SELECT coalesce(sum(bytes + versions_bytes), 0) AS b, coalesce(sum(objects), 0) AS n FROM storage.bucket_stats`,
        )
      ).rows[0];
      add('storage_bytes', st.b);
      add('storage_objects', st.n);
      add('auth_users', (await c.query(`SELECT count(*)::int AS n FROM auth.users`)).rows[0].n);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    return out;
  }
}
