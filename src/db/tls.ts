import type { Database } from './index.js';

/**
 * Database connection encryption (design 12): whether Stopalava's own connection uses TLS, how the
 * server is configured, and which clients are connected without it. TLS is chosen in DATABASE_URL
 * (sslmode=require or verify-full, with sslrootcert for your CA); DATABASE_REQUIRE_TLS makes the
 * server refuse to start on an unencrypted connection.
 */

const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '']);

export function urlTls(databaseUrl: string) {
  try {
    const u = new URL(databaseUrl);
    const host = u.hostname;
    return {
      host,
      local: LOCAL.has(host) || host.startsWith('/') || u.searchParams.has('host'),
      sslmode: u.searchParams.get('sslmode'),
    };
  } catch {
    return { host: '', local: true, sslmode: null };
  }
}

export async function tlsStatus(db: Database, databaseUrl: string) {
  const [mine, server, clients] = await Promise.all([
    db.query(`SELECT ssl, version, cipher, bits FROM pg_stat_ssl WHERE pid = pg_backend_pid()`),
    db.query(`SELECT current_setting('ssl') AS ssl, current_setting('ssl_min_protocol_version', true) AS min_protocol`),
    db.query(
      `SELECT coalesce(a.usename, '?') AS role, coalesce(nullif(a.application_name, ''), '?') AS application,
              s.ssl, count(*)::int AS connections
         FROM pg_stat_ssl s JOIN pg_stat_activity a ON a.pid = s.pid
        WHERE a.backend_type = 'client backend'
        GROUP BY 1, 2, 3 ORDER BY 1, 2`,
    ),
  ]);
  const url = urlTls(databaseUrl);
  return {
    server: { ssl: server.rows[0].ssl === 'on', min_protocol: server.rows[0].min_protocol ?? null },
    connection: {
      host: url.host,
      local: url.local,
      sslmode: url.sslmode,
      encrypted: !!mine.rows[0]?.ssl,
      protocol: mine.rows[0]?.version ?? null,
      cipher: mine.rows[0]?.cipher ?? null,
    },
    clients: clients.rows,
    unencrypted_clients: clients.rows.filter((r) => !r.ssl).reduce((n, r) => n + r.connections, 0),
  };
}
