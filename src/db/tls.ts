import type { Database } from './index.js';

/**
 * Database connection encryption (design 12): whether BautaBase's own connection uses TLS, how the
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

export interface PresentedCertificate {
  subject: string;
  issuer: string;
  valid_from: string;
  valid_to: string;
  fingerprint256: string;
  self_signed: boolean;
}

/**
 * The certificate chain the database server presents (Database settings → SSL, gap batch 9):
 * Postgres's SSLRequest, then a TLS handshake that only reads the certificates. Clients use the
 * last one when it is self-signed (the CA) as sslrootcert for sslmode=verify-full; when the
 * server leaves its CA out of the chain, that CA comes from whoever issued the certificate.
 * Resolves null when the server doesn't offer TLS.
 */
export async function presentedChain(
  host: string,
  port: number,
  timeoutMs = 5000,
): Promise<{ pem: string; certificates: PresentedCertificate[] } | null> {
  const net = await import('node:net');
  const tls = await import('node:tls');
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`No answer from ${host}:${port} within ${timeoutMs / 1000} s`));
    }, timeoutMs);
    const done = (fn: () => void) => {
      clearTimeout(timer);
      fn();
    };
    socket.once('error', (e) => done(() => reject(e)));
    socket.once('connect', () => {
      // SSLRequest: length 8, code 80877103.
      const req = Buffer.alloc(8);
      req.writeInt32BE(8, 0);
      req.writeInt32BE(80877103, 4);
      socket.write(req);
    });
    socket.once('data', (b) => {
      if (b[0] !== 0x53 /* S */) {
        socket.destroy();
        return done(() => resolve(null));
      }
      const secure = tls.connect({
        socket,
        servername: net.isIP(host) ? undefined : host,
        // Only reading what the server presents: nothing is sent over this connection.
        rejectUnauthorized: false,
      });
      secure.once('error', (e) => done(() => reject(e)));
      secure.once('secureConnect', () => {
        const chain: import('node:tls').DetailedPeerCertificate[] = [];
        let c = secure.getPeerCertificate(true);
        while (c?.raw && !chain.some((x) => x.fingerprint256 === c.fingerprint256)) {
          chain.push(c);
          c = c.issuerCertificate;
        }
        secure.destroy();
        const pem = chain
          .map(
            (x) =>
              `-----BEGIN CERTIFICATE-----\n${x.raw.toString('base64').replace(/.{64}/g, '$&\n').replace(/\n?$/, '\n')}-----END CERTIFICATE-----\n`,
          )
          .join('');
        const name = (o: Record<string, unknown> | undefined) =>
          o
            ? Object.entries(o)
                .map(([k, v]) => `${k}=${String(v)}`)
                .join(', ')
            : '';
        done(() =>
          resolve({
            pem,
            certificates: chain.map((x) => ({
              subject: name(x.subject as unknown as Record<string, unknown>),
              issuer: name(x.issuer as unknown as Record<string, unknown>),
              valid_from: new Date(x.valid_from).toISOString(),
              valid_to: new Date(x.valid_to).toISOString(),
              fingerprint256: x.fingerprint256,
              self_signed: x.fingerprint256 === x.issuerCertificate?.fingerprint256,
            })),
          }),
        );
      });
    });
  });
}
