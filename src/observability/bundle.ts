import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import { tarStream, type TarEntry } from '../backup/tar.js';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import { VERSION } from '../version.js';

/**
 * Support bundle (design 07): one .tar.gz with what someone helping you needs, and nothing that
 * would let them into the project. Secrets in the configuration are replaced by "[redacted]",
 * credentials are removed from URLs, IP addresses are replaced by a hash, and log entries are
 * limited to warnings and errors of the last 24 hours.
 */

const SECRET_KEY =
  /secret|password|passphrase|token|apikey|api_key|privatekey|private_key|credential|encryptionkey|localkeys|^key$|keys$|sealed/i;

/** A deep copy of `v` with secrets replaced. */
export function sanitize(v: unknown, key = ''): unknown {
  if (v === null || v === undefined) return v;
  if (typeof v === 'string') {
    if (SECRET_KEY.test(key) && v) return '[redacted]';
    // Credentials inside URLs (postgres://user:pass@host, smtp://...).
    return v.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^:/@\s]+):([^@\s]+)@/gi, '$1$2:[redacted]@');
  }
  if (Array.isArray(v)) return v.map((x) => sanitize(x, key));
  if (typeof v === 'object')
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, sanitize(x, k)]));
  return v;
}

const hashIp = (ip: unknown) =>
  typeof ip === 'string' && ip ? `ip-${createHash('sha256').update(ip).digest('hex').slice(0, 12)}` : ip;

export async function supportBundle(
  db: Database,
  cfg: Config,
  extra: { diagnostics: () => Promise<unknown>; health: () => Promise<unknown>; nodeId: string },
): Promise<Buffer> {
  const q = async (sql: string) => (await db.query(sql)).rows;
  const files: Record<string, unknown> = {
    'manifest.json': {
      stopalava_version: VERSION,
      created_at: new Date().toISOString(),
      node: extra.nodeId,
      node_version: process.version,
      platform: `${process.platform} ${process.arch}`,
      uptime_seconds: Math.round(process.uptime()),
      note: 'Secrets are redacted, IP addresses hashed; logs are warnings and errors from the last 24 hours.',
    },
    'config.json': sanitize(cfg),
    'diagnostics.json': await extra.diagnostics().catch((e) => ({ error: (e as Error).message })),
    'health.json': await extra.health().catch((e) => ({ error: (e as Error).message })),
    'database.json': {
      version: (await q(`SELECT version()`))[0].version,
      settings: await q(
        `SELECT name, setting, unit FROM pg_settings WHERE name IN ('max_connections', 'shared_buffers', 'work_mem',
           'effective_cache_size', 'wal_level', 'max_wal_senders', 'statement_timeout', 'shared_preload_libraries',
           'autovacuum', 'max_worker_processes', 'timezone')`,
      ),
      size_bytes: Number((await q(`SELECT pg_database_size(current_database()) AS n`))[0].n),
      extensions: await q(`SELECT extname, extversion FROM pg_extension ORDER BY 1`),
      connections: await q(
        `SELECT coalesce(state, 'background') AS state, count(*)::int AS n FROM pg_stat_activity GROUP BY 1`,
      ),
      largest_tables: await q(
        `SELECT schemaname || '.' || relname AS table, n_live_tup AS rows, pg_total_relation_size(relid) AS bytes
           FROM pg_stat_user_tables ORDER BY 3 DESC LIMIT 20`,
      ),
    },
    'migrations.json': await q(`SELECT source, name, applied_at FROM stopalava.schema_migrations ORDER BY applied_at`),
    'servers.json': await q(
      `SELECT id, hostname, version, store, started_at, last_seen, sync_error FROM sentinel.nodes ORDER BY last_seen DESC LIMIT 50`,
    ),
    'metrics.json': await q(
      `SELECT DISTINCT ON (node, name, labels) node, name, labels, value, at FROM stopalava.metric_points
        WHERE at > now() - interval '10 minutes' ORDER BY node, name, labels, at DESC`,
    ),
    'alerts.json': {
      rules: await q(
        `SELECT id, name, kind, params, threshold, window_min, severity, enabled, last_value, last_checked_at FROM stopalava.alert_rules`,
      ),
      incidents: await q(
        `SELECT rule_name, severity, started_at, resolved_at, message FROM stopalava.alert_incidents ORDER BY started_at DESC LIMIT 100`,
      ),
    },
    'request-stats-24h.json': await q(
      `SELECT service, route, method, status_class, sum(count)::bigint AS requests FROM stopalava.request_stats
        WHERE minute > now() - interval '24 hours' GROUP BY 1, 2, 3, 4 ORDER BY 5 DESC LIMIT 200`,
    ),
  };
  const logs = (
    await db.query(
      `SELECT at, service, level, event, request_id, trace_id, method, route, path, status, duration_ms, role, ip, message, data
         FROM stopalava.logs WHERE level IN ('warn', 'error') AND at > now() - interval '24 hours' ORDER BY id DESC LIMIT 5000`,
    )
  ).rows.map((r) => JSON.stringify(sanitize({ ...r, ip: hashIp(r.ip) })));
  const entries: TarEntry[] = Object.entries(files).map(([name, value]) => {
    const body = Buffer.from(JSON.stringify(value, null, 2));
    return { name: `stopalava-support/${name}`, size: body.length, body: async () => body };
  });
  const ndjson = Buffer.from(logs.join('\n') + (logs.length ? '\n' : ''));
  entries.push({
    name: 'stopalava-support/logs-warnings-and-errors.ndjson',
    size: ndjson.length,
    body: async () => ndjson,
  });
  const chunks: Buffer[] = [];
  const gz = tarStream(Readable.from(entries) as unknown as AsyncIterable<TarEntry>).pipe(createGzip());
  for await (const c of gz) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}
