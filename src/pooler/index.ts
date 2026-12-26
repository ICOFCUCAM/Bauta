// The built-in connection pooler (items 78, 603, 604): PostgreSQL's wire protocol on two ports,
// transaction mode (a server connection per transaction) and session mode (one per client
// session), in front of the database BautaBase uses. No other process or image.
//
// Clients log in with SCRAM-SHA-256 against the role's stored verifier; the client key that
// proves gives the pooler its own logins to PostgreSQL as that role, so it never holds a
// password. In transaction mode named prepared statements are tracked per client and prepared
// on whichever server connection runs them, so drivers that prepare (node-postgres, JDBC,
// asyncpg, psycopg 3) work as they do on a direct connection.
import { createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import { allowlist, type Allowlist } from '../net/allowlist.js';
import {
  BodyReader,
  CANCEL_REQUEST,
  GSSENC_REQUEST,
  MessageReader,
  PROTOCOL_3,
  ProtocolError,
  SSL_REQUEST,
  authMessage,
  backendKeyData,
  cstr,
  errorFields,
  errorResponse,
  int32,
  literal,
  message,
  parameterStatus,
  parseStartup,
  query,
  readyForQuery,
  startupPacket,
  type Message,
  type PgError,
} from './protocol.js';
import { ScramClient, ScramError, ScramServer, parseVerifier, type Verifier } from './scram.js';

export type PoolMode = 'transaction' | 'session';

/** Parameters PostgreSQL reports (GUC_REPORT) that a client may set: kept per client, applied to each server connection it uses. */
const TRACKED = ['client_encoding', 'DateStyle', 'TimeZone', 'IntervalStyle', 'application_name'];
/** Startup keys that are not settings. */
const NOT_GUCS = new Set(['user', 'database', 'replication']);
/** A name no statement has: closing it is a no-op that still answers CloseComplete. */
const NO_STATEMENT = 'bauta_pooler_none';

type Logger = Pick<import('../observability/telemetry.js').Telemetry, 'log'>;

/** Reads messages from a socket: awaited one by one during logins, then pushed to a handler. */
class Wire {
  reader = new MessageReader();
  closed = false;
  onMessage?: (m: Message) => void;
  onClose?: () => void;
  private waiter?: () => void;
  private onData = (d: Buffer) => {
    try {
      this.reader.push(d);
      this.drain();
    } catch {
      this.destroy();
    }
  };
  constructor(public sock: Duplex) {
    this.attach(sock);
  }
  private attach(sock: Duplex) {
    sock.on('data', this.onData);
    sock.on('error', () => {});
    sock.on('close', () => {
      if (this.closed) return;
      this.closed = true;
      this.waiter?.();
      this.onClose?.();
    });
  }
  /** Stops reading from the socket (before a TLS upgrade). */
  detach() {
    this.sock.removeListener('data', this.onData);
  }
  replace(sock: Duplex) {
    this.sock = sock;
    this.attach(sock);
  }
  drain() {
    if (this.onMessage) {
      let m: Message | null;
      while (!this.closed && (m = this.reader.next())) this.onMessage(m);
    } else this.waiter?.();
  }
  private async wait() {
    if (this.closed) throw new ProtocolError('connection closed');
    await new Promise<void>((r) => (this.waiter = r));
    this.waiter = undefined;
  }
  async startup(): Promise<Buffer> {
    for (;;) {
      const p = this.reader.startup();
      if (p) return p;
      await this.wait();
    }
  }
  async next(): Promise<Message> {
    for (;;) {
      const m = this.reader.next();
      if (m) return m;
      await this.wait();
    }
  }
  write(b: Buffer) {
    if (this.closed) return true;
    return this.sock.write(b);
  }
  destroy() {
    this.sock.destroy();
  }
}

interface Expect {
  k: '1' | '3' | 'sync';
  a: 'pass' | 'drop' | 'as1';
  prepare?: string;
}

class ServerConn {
  pid = 0;
  secret = 0;
  params = new Map<string, string>();
  prepared = new Set<string>();
  preparing = new Set<string>();
  expect: Expect[] = [];
  outstanding = 0;
  tx = 'I';
  client?: ClientConn;
  internal?: { resolve: () => void; reject: (e: Error) => void; error?: string };
  created = Date.now();
  lastUsed = Date.now();
  closed = false;
  paused = false;
  constructor(
    readonly wire: Wire,
    readonly pool: Pool,
  ) {}
}

interface Statement {
  sname: string;
  parse: Buffer;
}

class ClientConn {
  pid = randomInt(1, 2 ** 31 - 1);
  secret = randomInt(1, 2 ** 31 - 1);
  pool!: Pool;
  server?: ServerConn;
  pending: Message[] = [];
  acquiring = false;
  closed = false;
  paused = false;
  /** Values of TRACKED parameters the client chose. */
  want = new Map<string, string>();
  statements = new Map<string, Statement>();
  connectedAt = Date.now();
  lastActive = Date.now();
  constructor(
    readonly wire: Wire,
    readonly ip: string,
    readonly mode: PoolMode,
    readonly tls: boolean,
  ) {}
}

interface Waiter {
  client: ClientConn;
  resolve: (s: ServerConn) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  since: number;
}

class Pool {
  all = new Set<ServerConn>();
  idle: ServerConn[] = [];
  waiting: Waiter[] = [];
  clients = new Set<ClientConn>();
  connecting = 0;
  clientKey?: Buffer;
  verifier?: Verifier;
  /** ParameterStatus values of this pool's servers, for clients that log in before using one. */
  params?: Map<string, string>;
  stats = {
    transactions: 0,
    queries: 0,
    bytesIn: 0,
    bytesOut: 0,
    waits: 0,
    waitMs: 0,
    maxWaitMs: 0,
    timeouts: 0,
    serverConnects: 0,
    serverErrors: 0,
  };
  constructor(
    readonly key: string,
    readonly user: string,
    readonly database: string,
    readonly mode: PoolMode,
    /** Startup settings other than the tracked ones: servers start with them. */
    readonly startup: [string, string][],
  ) {}
  get size() {
    return this.all.size + this.connecting;
  }
}

export interface PoolerStats {
  enabled: boolean;
  ports: { transaction: number | null; session: number | null };
  tls: boolean;
  settings: {
    pool_size: number;
    max_client_connections: number;
    query_wait_timeout_s: number;
    server_idle_timeout_s: number;
    server_lifetime_s: number;
  };
  clients: number;
  auth_failures: number;
  refused: number;
  bans: ReturnType<Pooler['bans']>;
  pools: {
    id: string;
    user: string;
    database: string;
    mode: PoolMode;
    settings: Record<string, string>;
    clients: { total: number; active: number; waiting: number };
    servers: { total: number; active: number; idle: number; connecting: number };
    transactions: number;
    queries: number;
    bytes_in: number;
    bytes_out: number;
    waits: number;
    avg_wait_ms: number;
    max_wait_ms: number;
    timeouts: number;
    server_connects: number;
    server_errors: number;
  }[];
}

class PoolerError extends Error {
  constructor(readonly pg: PgError) {
    super(pg.message);
  }
}

interface Upstream {
  host?: string;
  port: number;
  path?: string;
  tls?: tls.ConnectionOptions;
}

function upstreamOf(databaseUrl: string): Upstream {
  const u = new URL(databaseUrl);
  const port = Number(u.port || 5432);
  const hostParam = u.searchParams.get('host');
  const host = hostParam ?? decodeURIComponent(u.hostname);
  if (host.startsWith('/')) return { path: `${host}/.s.PGSQL.${port}`, port };
  const mode = u.searchParams.get('sslmode');
  const tlsOpts =
    mode === 'require' || mode === 'verify-ca' || mode === 'verify-full'
      ? { rejectUnauthorized: mode !== 'require', ...(mode === 'verify-full' && { servername: host }) }
      : undefined;
  return { host: host || 'localhost', port, tls: tlsOpts };
}

export class Pooler {
  private pools = new Map<string, Pool>();
  private clients = new Map<number, ClientConn>();
  private listeners: net.Server[] = [];
  private ports: { transaction: number | null; session: number | null } = { transaction: null, session: null };
  private secure?: tls.SecureContext;
  private sweeper?: NodeJS.Timeout;
  private failures = new Map<string, { n: number; since: number; blockedUntil?: number }>();
  private authFailures = 0;
  private refused = 0;
  private allowKey = '';
  private allowed: Allowlist = allowlist([]);
  private lookupFn?: boolean;
  private fakeSalt = randomBytes(32);
  private upstream: Upstream;

  constructor(
    private cfg: Config,
    private db: Database,
    private log?: Logger,
  ) {
    this.upstream = upstreamOf(cfg.databaseUrl);
  }

  get enabled() {
    return this.listeners.length > 0;
  }

  /** Listens on the configured ports (0 picks a free port). */
  async start(override?: { port?: number | null; sessionPort?: number | null; host?: string }) {
    const p = this.cfg.pooler;
    const port = override && 'port' in override ? override.port : p.port;
    const sessionPort = override && 'sessionPort' in override ? override.sessionPort : p.sessionPort;
    const host = override?.host ?? p.host;
    if (p.tlsCert && p.tlsKey)
      this.secure = tls.createSecureContext({ cert: readFileSync(p.tlsCert), key: readFileSync(p.tlsKey) });
    const listen = (mode: PoolMode, at: number) =>
      new Promise<number>((resolve, reject) => {
        const srv = net.createServer((sock) => void this.accept(sock, mode));
        srv.on('error', reject);
        srv.listen(at, host, () => {
          srv.removeListener('error', reject);
          this.listeners.push(srv);
          resolve((srv.address() as net.AddressInfo).port);
        });
      });
    if (port !== undefined && port !== null) this.ports.transaction = await listen('transaction', port);
    if (sessionPort !== undefined && sessionPort !== null) this.ports.session = await listen('session', sessionPort);
    if (this.enabled) {
      this.sweeper = setInterval(() => this.sweep(), 5_000);
      this.sweeper.unref();
      this.log?.log({
        service: 'pooler',
        level: 'info',
        event: 'pooler.started',
        message: `Connection pooler listening (transaction: ${this.ports.transaction ?? 'off'}, session: ${this.ports.session ?? 'off'})`,
        data: { ...this.ports },
      });
    }
    return { ...this.ports };
  }

  /**
   * A database failover: new server connections go to `databaseUrl`. Idle ones to the old primary
   * close now; busy ones close when their transaction ends (they error if the old primary is gone).
   */
  retarget(databaseUrl: string) {
    this.upstream = upstreamOf(databaseUrl);
    for (const pool of this.pools.values()) {
      for (const s of pool.idle) this.destroyServer(s);
      pool.idle = [];
      pool.params = undefined;
    }
  }

  async stop() {
    clearInterval(this.sweeper);
    await Promise.all(this.listeners.map((l) => new Promise<void>((r) => l.close(() => r()))));
    this.listeners = [];
    for (const c of this.clients.values()) c.wire.destroy();
    for (const pool of this.pools.values()) for (const s of pool.all) this.destroyServer(s);
  }

  // ------------------------------------------------------------------ client side

  private async accept(sock: net.Socket, mode: PoolMode) {
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 60_000);
    const ip = (sock.remoteAddress ?? '').replace(/^::ffff:/, '');
    const wire = new Wire(sock);
    let client: ClientConn | undefined;
    const fatal = (e: PgError) => {
      wire.write(errorResponse({ ...e, severity: 'FATAL' }));
      sock.end();
    };
    try {
      const key = this.cfg.networkAllowlist.join(',');
      if (key !== this.allowKey) {
        this.allowKey = key;
        this.allowed = allowlist(this.cfg.networkAllowlist);
      }
      let secured = false;
      let startup: ReturnType<typeof parseStartup> | undefined;
      while (!startup) {
        const pkt = await wire.startup();
        const code = pkt.readInt32BE(4);
        if (code === SSL_REQUEST && !secured) {
          if (!this.secure) {
            wire.write(Buffer.from('N'));
            continue;
          }
          wire.detach();
          // Bytes sent before the TLS handshake would be read as if encrypted (CVE-2021-23214).
          if (wire.reader.buffered) throw new ProtocolError('data received before the TLS handshake');
          sock.write(Buffer.from('S'));
          const t = new tls.TLSSocket(sock, { isServer: true, secureContext: this.secure });
          wire.replace(t);
          secured = true;
          continue;
        }
        if (code === GSSENC_REQUEST) {
          wire.write(Buffer.from('N'));
          continue;
        }
        if (code === CANCEL_REQUEST) {
          this.cancel(pkt);
          sock.end();
          return;
        }
        if (code >> 16 !== 3) return fatal({ code: '08P01', message: 'unsupported frontend protocol' });
        startup = parseStartup(Buffer.concat([pkt.subarray(0, 4), int32(PROTOCOL_3), pkt.subarray(8)]));
        // A newer 3.x minor version or protocol options (_pq_.*): answer with what the pooler speaks.
        const options = [...startup.params.keys()].filter((k) => k.startsWith('_pq_.'));
        if ((code & 0xffff) > 0 || options.length) {
          for (const o of options) startup.params.delete(o);
          wire.write(message('v', Buffer.concat([int32(0), int32(options.length), ...options.map(cstr)])));
        }
      }
      if (!this.allowed.empty && !this.allowed.allows(ip)) {
        this.refusal(ip, 'network_restricted', 'Address not in NETWORK_ALLOWLIST');
        return fatal({ code: '28000', message: 'Your network address is not allowed to reach this project' });
      }
      if (this.cfg.pooler.requireTls && !secured) {
        this.refusal(ip, 'tls_required', 'Plain-text connection refused (POOLER_REQUIRE_TLS)');
        return fatal({ code: '28000', message: 'The connection pooler requires TLS: connect with sslmode=require' });
      }
      const params = startup.params;
      const user = params.get('user');
      if (!user) return fatal({ code: '28000', message: 'no user name given' });
      if (params.has('replication'))
        return fatal({
          code: '08P01',
          message: 'Replication connections are not supported through the pooler: connect to the database directly',
        });
      const blocked = this.failures.get(ip)?.blockedUntil;
      if (blocked && blocked > Date.now()) {
        this.refusal(ip, 'banned', 'Address banned after repeated failed logins');
        return fatal({ code: '28000', message: 'Too many failed logins from this address: try again later' });
      }
      if (this.clients.size >= this.cfg.pooler.maxClients) {
        this.refused++;
        this.refusal(ip, 'too_many_clients', `POOLER_MAX_CLIENT_CONN (${this.cfg.pooler.maxClients}) reached`);
        return fatal({
          code: '53300',
          message: `Too many client connections to the pooler (POOLER_MAX_CLIENT_CONN = ${this.cfg.pooler.maxClients})`,
        });
      }
      const database = params.get('database') || user;
      client = new ClientConn(wire, ip, mode, secured);
      for (const k of TRACKED) if (params.has(k)) client.want.set(k, params.get(k)!);
      const extras = [...params]
        .filter(([k]) => !NOT_GUCS.has(k) && !TRACKED.includes(k))
        .sort(([a], [b]) => a.localeCompare(b));
      const verifier = await this.authenticate(wire, user, ip);
      const poolKey = JSON.stringify([user, database, mode, extras]);
      let pool = this.pools.get(poolKey);
      if (!pool) this.pools.set(poolKey, (pool = new Pool(poolKey, user, database, mode, extras)));
      pool.clientKey = verifier.clientKey;
      pool.verifier = verifier.v;
      client.pool = pool;
      this.clients.set(client.pid, client);
      pool.clients.add(client);
      wire.onClose = () => this.clientGone(client!);
      this.log?.log({
        service: 'pooler',
        level: 'info',
        event: 'pooler.client_connected',
        message: `Client connected as ${user} to ${database} (${mode} mode${client.tls ? ', TLS' : ''})`,
        data: { ip, user, database, mode, tls: client.tls, pid: client.pid },
      });

      // Session mode: the client keeps one server connection; transaction mode learns the
      // server's parameters once per pool.
      let reported: Map<string, string>;
      if (mode === 'session') {
        const s = await this.acquire(client);
        await this.link(s, client, false);
        reported = s.params;
      } else {
        if (!pool.params) {
          const s = await this.acquire(client);
          pool.params = new Map(s.params);
          this.give(s);
        }
        reported = pool.params;
      }
      for (const [k, v] of reported) wire.write(parameterStatus(k, client.want.get(k) ?? v));
      wire.write(backendKeyData(client.pid, client.secret));
      wire.write(readyForQuery('I'));
      wire.onMessage = (m) => this.onClientMessage(client!, m);
      wire.drain();
    } catch (e) {
      const pg: PgError =
        e instanceof PoolerError
          ? e.pg
          : e instanceof ProtocolError
            ? { code: '08P01', message: `invalid frontend message: ${e.message}` }
            : { code: '58000', message: `pooler error: ${(e as Error).message}` };
      if (client) this.clientGone(client);
      if (!wire.closed) fatal(pg);
    }
  }

  /** Looks up the role's SCRAM verifier (pg_authid, or bauta.pooler_auth when BautaBase isn't a superuser). */
  private async secretOf(
    user: string,
  ): Promise<{ secret: string | null; valid_until: Date | null; can_login: boolean } | undefined> {
    if (this.lookupFn === undefined)
      this.lookupFn = (
        await this.db.query(`SELECT to_regprocedure('bauta.pooler_auth(text)') IS NOT NULL AS ok`)
      ).rows[0].ok;
    const sql = this.lookupFn
      ? `SELECT secret, valid_until, can_login FROM bauta.pooler_auth($1)`
      : `SELECT rolpassword AS secret, rolvaliduntil AS valid_until, rolcanlogin AS can_login FROM pg_catalog.pg_authid WHERE rolname = $1`;
    try {
      return (await this.db.query(sql, [user])).rows[0];
    } catch (e) {
      throw new PoolerError({
        code: '58000',
        message: 'The pooler cannot read role passwords',
        detail: (e as Error).message,
        hint: 'BautaBase connects as a role that cannot read pg_authid: create bauta.pooler_auth as a superuser (see docs/database.md#connection-pooler).',
      });
    }
  }

  private async authenticate(wire: Wire, user: string, ip: string): Promise<{ v: Verifier; clientKey: Buffer }> {
    const row = await this.secretOf(user);
    const real = parseVerifier(row?.secret);
    const usable = real && row!.can_login && (!row!.valid_until || new Date(row!.valid_until) > new Date());
    // Unknown roles, roles without a SCRAM password, or that may not log in go through the same
    // exchange with a verifier nobody can satisfy, so the answer doesn't say which roles exist.
    const v: Verifier =
      usable && real
        ? real
        : {
            iterations: 4096,
            salt: createHmac('sha256', this.fakeSalt).update(user).digest().subarray(0, 16).toString('base64'),
            storedKey: randomBytes(32),
            serverKey: randomBytes(32),
          };
    const why = !row
      ? 'no such role'
      : !real
        ? 'the role has no SCRAM-SHA-256 password'
        : !row.can_login
          ? 'the role may not log in'
          : 'the password has expired';
    wire.write(authMessage(10, Buffer.concat([cstr('SCRAM-SHA-256'), Buffer.from([0])])));
    const fail = (reason: string): never => {
      this.authFailures++;
      const f = this.failures.get(ip);
      const now = Date.now();
      const entry = f && now - f.since < 300_000 ? f : { n: 0, since: now };
      entry.n++;
      if (entry.n >= 20) entry.blockedUntil = now + 900_000;
      this.failures.set(ip, entry);
      this.log?.log({
        service: 'pooler',
        level: 'warn',
        event: 'pooler.auth_failed',
        message: `Pooler login failed for role ${user}`,
        data: { ip, user, reason },
      });
      throw new PoolerError({ code: '28P01', message: `password authentication failed for user "${user}"` });
    };
    try {
      const first = await wire.next();
      if (first.type !== 'p') throw new ProtocolError('expected a SASL response');
      const r = new BodyReader(first.body);
      if (r.cstr() !== 'SCRAM-SHA-256') throw new ScramError('unsupported SASL mechanism');
      const len = r.int32();
      const scram = new ScramServer(v);
      wire.write(authMessage(11, Buffer.from(scram.first(r.bytes(len).toString('utf8')))));
      const second = await wire.next();
      if (second.type !== 'p') throw new ProtocolError('expected a SASL response');
      const out = scram.final(second.body.toString('utf8'));
      if (!usable) fail(why);
      wire.write(authMessage(12, Buffer.from(out.serverFinal)));
      wire.write(authMessage(0));
      this.failures.delete(ip);
      return { v, clientKey: out.clientKey };
    } catch (e) {
      if (e instanceof ScramError) fail(usable ? e.message : why);
      throw e;
    }
  }

  private cancel(pkt: Buffer) {
    if (pkt.length < 16) return;
    const c = this.clients.get(pkt.readInt32BE(8));
    if (!c || c.secret !== pkt.readInt32BE(12) || !c.server) return;
    const s = c.server;
    const sock = this.dial();
    sock.on('error', () => {});
    sock.on('connect', () => {
      const b = Buffer.alloc(16);
      b.writeInt32BE(16, 0);
      b.writeInt32BE(CANCEL_REQUEST, 4);
      b.writeInt32BE(s.pid, 8);
      b.writeInt32BE(s.secret, 12);
      sock.end(b);
    });
  }

  private onClientMessage(c: ClientConn, m: Message) {
    c.lastActive = Date.now();
    if (m.type === 'X') {
      this.clientGone(c);
      c.wire.destroy();
      return;
    }
    c.pending.push(m);
    this.pump(c);
  }

  /** Sends the client's waiting messages to its server connection, getting one first if needed. */
  private pump(c: ClientConn) {
    if (c.closed || c.acquiring) return;
    if (!c.server) {
      if (!c.pending.length) return;
      c.acquiring = true;
      this.acquire(c).then(
        (s) => {
          c.acquiring = false;
          if (c.closed) return this.give(s);
          void this.link(s, c, true);
        },
        (e: Error) => {
          c.acquiring = false;
          const pg = e instanceof PoolerError ? e.pg : { code: '08006', message: e.message };
          c.wire.write(errorResponse({ ...pg, severity: 'FATAL' }));
          c.wire.sock.end();
          this.clientGone(c);
        },
      );
      return;
    }
    const s = c.server;
    while (c.pending.length && c.server === s && !s.internal && !s.closed) this.forward(c, s, c.pending.shift()!);
  }

  private writeServer(c: ClientConn, s: ServerConn, b: Buffer) {
    c.pool.stats.bytesIn += b.length;
    if (!s.wire.write(b) && !c.paused) {
      c.paused = true;
      c.wire.sock.pause();
      s.wire.sock.once('drain', () => {
        c.paused = false;
        c.wire.sock.resume();
      });
    }
  }

  private writeClient(s: ServerConn, c: ClientConn, b: Buffer) {
    s.pool.stats.bytesOut += b.length;
    if (!c.wire.write(b) && !s.paused) {
      s.paused = true;
      s.wire.sock.pause();
      c.wire.sock.once('drain', () => {
        s.paused = false;
        s.wire.sock.resume();
      });
    }
  }

  private forward(c: ClientConn, s: ServerConn, m: Message) {
    const tx = c.mode === 'transaction';
    switch (m.type) {
      case 'Q':
      case 'S':
        s.outstanding++;
        c.pool.stats.queries++;
        if (tx) s.expect.push({ k: 'sync', a: 'pass' });
        return this.writeServer(c, s, m.raw);
      case 'P': {
        if (!tx) return this.writeServer(c, s, m.raw);
        const r = new BodyReader(m.body);
        const name = r.cstr();
        if (!name) {
          s.expect.push({ k: '1', a: 'pass' });
          return this.writeServer(c, s, m.raw);
        }
        const rest = r.rest();
        const sname = `bauta_${createHash('sha256').update(rest).digest('hex').slice(0, 24)}`;
        const parse = message('P', Buffer.concat([cstr(sname), rest]));
        c.statements.set(name, { sname, parse });
        if (s.prepared.has(sname) || s.preparing.has(sname)) {
          s.expect.push({ k: '3', a: 'as1' });
          return this.writeServer(c, s, message('C', Buffer.concat([Buffer.from('S'), cstr(NO_STATEMENT)])));
        }
        s.preparing.add(sname);
        s.expect.push({ k: '1', a: 'pass', prepare: sname });
        return this.writeServer(c, s, parse);
      }
      case 'B': {
        if (!tx) return this.writeServer(c, s, m.raw);
        const r = new BodyReader(m.body);
        const portal = r.cstr();
        const st = c.statements.get(r.cstr());
        if (!st) return this.writeServer(c, s, m.raw);
        this.ensure(c, s, st);
        return this.writeServer(c, s, message('B', Buffer.concat([cstr(portal), cstr(st.sname), r.rest()])));
      }
      case 'D': {
        if (!tx || m.body[0] !== 0x53 /* S */) return this.writeServer(c, s, m.raw);
        const st = c.statements.get(new BodyReader(m.body.subarray(1)).cstr());
        if (!st) return this.writeServer(c, s, m.raw);
        this.ensure(c, s, st);
        return this.writeServer(c, s, message('D', Buffer.concat([Buffer.from('S'), cstr(st.sname)])));
      }
      case 'C': {
        if (!tx) return this.writeServer(c, s, m.raw);
        s.expect.push({ k: '3', a: 'pass' });
        if (m.body[0] === 0x53) {
          const name = new BodyReader(m.body.subarray(1)).cstr();
          if (c.statements.delete(name))
            // The server keeps the statement for the next client that prepares the same query.
            return this.writeServer(c, s, message('C', Buffer.concat([Buffer.from('S'), cstr(NO_STATEMENT)])));
        }
        return this.writeServer(c, s, m.raw);
      }
      default:
        return this.writeServer(c, s, m.raw);
    }
  }

  /** Prepares a client's statement on this server connection when it doesn't have it yet. */
  private ensure(c: ClientConn, s: ServerConn, st: Statement) {
    if (s.prepared.has(st.sname) || s.preparing.has(st.sname)) return;
    s.preparing.add(st.sname);
    s.expect.push({ k: '1', a: 'drop', prepare: st.sname });
    this.writeServer(c, s, st.parse);
  }

  private clientGone(c: ClientConn) {
    if (c.closed) return;
    c.closed = true;
    if (this.clients.has(c.pid))
      this.log?.log({
        service: 'pooler',
        level: 'info',
        event: 'pooler.client_disconnected',
        message: `Client ${c.pool?.user ?? ''} disconnected after ${Math.round((Date.now() - c.connectedAt) / 1000)}s`,
        data: {
          ip: c.ip,
          user: c.pool?.user,
          database: c.pool?.database,
          pid: c.pid,
          seconds: Math.round((Date.now() - c.connectedAt) / 1000),
        },
      });
    this.clients.delete(c.pid);
    c.pool?.clients.delete(c);
    if (c.pool) {
      const w = c.pool.waiting.findIndex((x) => x.client === c);
      if (w >= 0) {
        clearTimeout(c.pool.waiting[w].timer);
        c.pool.waiting.splice(w, 1);
      }
    }
    const s = c.server;
    if (!s) return;
    c.server = undefined;
    s.client = undefined;
    if (s.paused) {
      s.paused = false;
      s.wire.sock.resume();
    }
    const clean = s.tx === 'I' && s.outstanding === 0 && !s.internal;
    if (!clean) return this.destroyServer(s);
    if (c.mode === 'session')
      return void this.internal(s, 'DISCARD ALL').then(
        () => {
          s.prepared.clear();
          s.preparing.clear();
          this.give(s);
        },
        () => this.destroyServer(s),
      );
    this.give(s);
  }

  // ------------------------------------------------------------------ server side

  private dial(): net.Socket {
    const u = this.upstream;
    return u.path ? net.connect(u.path) : net.connect(u.port, u.host);
  }

  private async connectServer(pool: Pool): Promise<ServerConn> {
    const raw = this.dial();
    raw.setNoDelay?.(true);
    raw.setKeepAlive?.(true, 60_000);
    let sock: Duplex = raw;
    try {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timed out connecting to the database')), 10_000);
        raw.once('connect', () => (clearTimeout(t), resolve()));
        raw.once('error', (e) => (clearTimeout(t), reject(e)));
      });
      if (this.upstream.tls) {
        raw.write(int32(8));
        raw.write(int32(SSL_REQUEST));
        const answer = await new Promise<string>((resolve, reject) => {
          raw.once('data', (d) => resolve(d.toString('latin1', 0, 1)));
          raw.once('error', reject);
        });
        if (answer !== 'S') throw new Error('the database does not accept TLS, but DATABASE_URL requires it');
        const t = tls.connect({ socket: raw, ...this.upstream.tls });
        await new Promise<void>((resolve, reject) => {
          t.once('secureConnect', resolve);
          t.once('error', reject);
        });
        sock = t;
      }
    } catch (e) {
      raw.destroy();
      pool.stats.serverErrors++;
      this.serverError(pool, `could not reach the database: ${(e as Error).message}`);
      throw new PoolerError({
        code: '08006',
        message: `The pooler could not reach the database: ${(e as Error).message}`,
      });
    }
    const wire = new Wire(sock);
    const s = new ServerConn(wire, pool);
    try {
      wire.write(startupPacket(new Map([['user', pool.user], ['database', pool.database], ...pool.startup])));
      let scram: ScramClient | undefined;
      for (;;) {
        const m = await wire.next();
        if (m.type === 'R') {
          const code = m.body.readInt32BE(0);
          if (code === 0) continue;
          if (code === 10) {
            const mechs = m.body.subarray(4).toString('utf8').split('\0');
            if (!mechs.includes('SCRAM-SHA-256') || !pool.clientKey || !pool.verifier)
              throw new Error('the database offers no SCRAM-SHA-256 login');
            scram = new ScramClient(pool.clientKey, pool.verifier);
            const data = Buffer.from(scram.first());
            wire.write(message('p', Buffer.concat([cstr('SCRAM-SHA-256'), int32(data.length), data])));
          } else if (code === 11 && scram)
            wire.write(message('p', Buffer.from(scram.final(m.body.subarray(4).toString('utf8')))));
          else if (code === 12 && scram) scram.verify(m.body.subarray(4).toString('utf8'));
          else
            throw new Error(
              `the database asks for ${code === 5 ? 'an md5' : code === 3 ? 'a clear-text' : 'an unsupported'} password; the pooler logs in with SCRAM-SHA-256 (set password_encryption = scram-sha-256 and the role's password again)`,
            );
        } else if (m.type === 'S') {
          const r = new BodyReader(m.body);
          s.params.set(r.cstr(), r.cstr());
        } else if (m.type === 'K') {
          s.pid = m.body.readInt32BE(0);
          s.secret = m.body.readInt32BE(4);
        } else if (m.type === 'E') {
          const f = errorFields(m.body);
          throw new PoolerError({
            code: f.C ?? '08006',
            message: f.M ?? 'the database refused the connection',
            detail: f.D,
            hint: f.H,
          });
        } else if (m.type === 'Z') break;
      }
    } catch (e) {
      wire.destroy();
      pool.stats.serverErrors++;
      this.serverError(
        pool,
        `could not log in to the database: ${e instanceof PoolerError ? e.pg.message : (e as Error).message}`,
      );
      if (e instanceof PoolerError) throw e;
      throw new PoolerError({
        code: '08006',
        message: `The pooler could not log in to the database: ${(e as Error).message}`,
      });
    }
    pool.stats.serverConnects++;
    pool.all.add(s);
    wire.onClose = () => this.serverGone(s);
    wire.onMessage = (m) => this.onServerMessage(s, m);
    wire.drain();
    return s;
  }

  private acquire(c: ClientConn): Promise<ServerConn> {
    const pool = c.pool;
    for (let s = pool.idle.pop(); s; s = pool.idle.pop()) if (!s.closed) return Promise.resolve(s);
    if (pool.size < this.cfg.pooler.poolSize) {
      pool.connecting++;
      return this.connectServer(pool).finally(() => pool.connecting--);
    }
    return new Promise((resolve, reject) => {
      const w: Waiter = {
        client: c,
        since: Date.now(),
        resolve,
        reject,
        timer: setTimeout(() => {
          const i = pool.waiting.indexOf(w);
          if (i >= 0) pool.waiting.splice(i, 1);
          pool.stats.timeouts++;
          this.log?.log({
            service: 'pooler',
            level: 'warn',
            event: 'pooler.wait_timeout',
            message: `A client waited ${this.cfg.pooler.queryWaitTimeoutSec}s for a server connection (pool ${pool.user}@${pool.database}, ${pool.mode})`,
            data: { user: pool.user, database: pool.database, mode: pool.mode, pool_size: this.cfg.pooler.poolSize },
          });
          reject(
            new PoolerError({
              code: '53300',
              message: `Timed out waiting for a database connection: all ${this.cfg.pooler.poolSize} of the pool's connections are in use`,
              hint: 'Raise the pool size (POOLER_DEFAULT_POOL_SIZE) or keep transactions short.',
            }),
          );
        }, this.cfg.pooler.queryWaitTimeoutSec * 1000),
      };
      pool.waiting.push(w);
    });
  }

  /** Gives a free server connection to the next waiting client, or keeps it idle. */
  private give(s: ServerConn) {
    const pool = s.pool;
    if (s.closed) return;
    s.lastUsed = Date.now();
    if (Date.now() - s.created > this.cfg.pooler.serverLifetimeSec * 1000 || pool.all.size > this.cfg.pooler.poolSize)
      return this.destroyServer(s);
    const w = pool.waiting.shift();
    if (w) {
      clearTimeout(w.timer);
      const ms = Date.now() - w.since;
      pool.stats.waits++;
      pool.stats.waitMs += ms;
      pool.stats.maxWaitMs = Math.max(pool.stats.maxWaitMs, ms);
      return w.resolve(s);
    }
    pool.idle.push(s);
  }

  /** Attaches a server connection to a client, after giving it the client's settings. */
  private async link(s: ServerConn, c: ClientConn, pump: boolean) {
    s.client = c;
    c.server = s;
    s.expect = [];
    s.outstanding = 0;
    const sets = [...c.want].filter(([k, v]) => s.params.get(k) !== v).map(([k, v]) => `SET ${k} TO ${literal(v)}`);
    if (sets.length) {
      try {
        await this.internal(s, sets.join('; '));
      } catch (e) {
        c.wire.write(errorResponse({ code: '22023', message: (e as Error).message, severity: 'FATAL' }));
        c.wire.sock.end();
        this.clientGone(c);
        return;
      }
    }
    if (pump) this.pump(c);
  }

  private internal(s: ServerConn, sql: string): Promise<void> {
    return new Promise((resolve, reject) => {
      s.internal = { resolve, reject };
      s.wire.write(query(sql));
    });
  }

  private onServerMessage(s: ServerConn, m: Message) {
    if (m.type === 'S') {
      const r = new BodyReader(m.body);
      const k = r.cstr();
      const v = r.cstr();
      s.params.set(k, v);
      if (!s.internal && s.client && TRACKED.includes(k)) s.client.want.set(k, v);
    }
    if (s.internal) {
      if (m.type === 'E') s.internal.error = errorFields(m.body).M ?? 'error';
      if (m.type === 'Z') {
        s.tx = String.fromCharCode(m.body[0]);
        const it = s.internal;
        s.internal = undefined;
        if (it.error) it.reject(new Error(it.error));
        else it.resolve();
        if (s.client) this.pump(s.client);
      }
      return;
    }
    const c = s.client;
    if (!c) {
      // An idle server connection speaks only to say it is closing.
      if (m.type === 'E') this.destroyServer(s);
      return;
    }
    switch (m.type) {
      case '1':
      case '3': {
        const e = s.expect[0] && s.expect[0].k !== 'sync' ? s.expect.shift() : undefined;
        if (e?.prepare) {
          s.preparing.delete(e.prepare);
          s.prepared.add(e.prepare);
        }
        if (e?.a === 'drop') return;
        if (e?.a === 'as1') return this.writeClient(s, c, message('1'));
        return this.writeClient(s, c, m.raw);
      }
      case 'C': {
        const tag = m.body.toString('latin1', 0, m.body.length - 1);
        if (tag === 'DISCARD ALL' || tag === 'DEALLOCATE ALL') {
          s.prepared.clear();
          s.preparing.clear();
        }
        return this.writeClient(s, c, m.raw);
      }
      case 'Z': {
        // Messages after an error are skipped up to the Sync: what they would have answered won't come.
        for (let e = s.expect.shift(); e; e = s.expect.shift()) {
          if (e.k === 'sync') break;
          if (e.prepare) s.preparing.delete(e.prepare);
        }
        s.outstanding = Math.max(0, s.outstanding - 1);
        s.tx = String.fromCharCode(m.body[0]);
        if (s.tx === 'I') c.pool.stats.transactions++;
        this.writeClient(s, c, m.raw);
        if (c.mode === 'transaction' && s.tx === 'I' && s.outstanding === 0) {
          c.server = undefined;
          s.client = undefined;
          if (s.paused) {
            s.paused = false;
            s.wire.sock.resume();
          }
          this.give(s);
          this.pump(c);
        }
        return;
      }
      default:
        return this.writeClient(s, c, m.raw);
    }
  }

  private serverGone(s: ServerConn) {
    if (s.closed) return;
    s.closed = true;
    const pool = s.pool;
    pool.all.delete(s);
    const i = pool.idle.indexOf(s);
    if (i >= 0) pool.idle.splice(i, 1);
    s.internal?.reject(new Error('the database closed the connection'));
    const c = s.client;
    if (c && !c.closed) {
      c.server = undefined;
      c.wire.write(
        errorResponse({
          code: '08006',
          message: 'The database closed the connection (through the pooler)',
          severity: 'FATAL',
        }),
      );
      c.wire.sock.end();
      this.clientGone(c);
    }
    // A client waiting for this pool can have the freed place.
    const w = pool.waiting[0];
    if (w && pool.size < this.cfg.pooler.poolSize) {
      pool.waiting.shift();
      clearTimeout(w.timer);
      pool.connecting++;
      this.connectServer(pool)
        .finally(() => pool.connecting--)
        .then(w.resolve, w.reject);
    }
  }

  private destroyServer(s: ServerConn) {
    if (!s.closed) s.wire.write(message('X'));
    s.wire.sock.end();
    this.serverGone(s);
    setTimeout(() => s.wire.destroy(), 1000).unref();
  }

  private sweep() {
    const now = Date.now();
    const p = this.cfg.pooler;
    for (const pool of this.pools.values()) {
      for (const s of [...pool.idle])
        if (now - s.lastUsed > p.serverIdleTimeoutSec * 1000 || now - s.created > p.serverLifetimeSec * 1000)
          this.destroyServer(s);
      // Above a lowered pool size, idle connections go first.
      while (pool.all.size > p.poolSize && pool.idle.length) this.destroyServer(pool.idle.shift()!);
      if (!pool.all.size && !pool.clients.size && !pool.connecting) this.pools.delete(pool.key);
    }
    for (const [ip, f] of this.failures)
      if (now - f.since > 900_000 && (!f.blockedUntil || f.blockedUntil < now)) this.failures.delete(ip);
  }

  /** Closes a pool's idle server connections (they reconnect on demand). */
  reconnect(id: string): boolean {
    const pool = [...this.pools.values()].find((p) => this.idOf(p) === id);
    if (!pool) return false;
    for (const s of [...pool.idle]) this.destroyServer(s);
    for (const s of pool.all) if (!s.client) this.destroyServer(s);
    this.log?.log({
      service: 'pooler',
      level: 'info',
      event: 'pooler.reconnect',
      message: `Pool ${pool.user}@${pool.database} (${pool.mode}) recycled: idle server connections closed`,
      data: { pool: id, user: pool.user, database: pool.database },
    });
    return true;
  }

  /** Addresses that failed to log in recently, and those banned for it (Supabase's "Banned IPs"). */
  bans(): { ip: string; failures: number; since: string; banned_until: string | null }[] {
    const now = Date.now();
    return [...this.failures]
      .filter(([, f]) => now - f.since < 900_000 || (f.blockedUntil ?? 0) > now)
      .map(([ip, f]) => ({
        ip,
        failures: f.n,
        since: new Date(f.since).toISOString(),
        banned_until: f.blockedUntil && f.blockedUntil > now ? new Date(f.blockedUntil).toISOString() : null,
      }))
      .sort((a, b) => Number(!!b.banned_until) - Number(!!a.banned_until) || b.failures - a.failures);
  }

  /** Lifts a ban (and forgets the failures) for one address; true if there was one. */
  unban(ip: string): boolean {
    return this.failures.delete(ip);
  }

  private refusal(ip: string, reason: string, message: string) {
    this.log?.log({ service: 'pooler', level: 'warn', event: 'pooler.refused', message, data: { ip, reason } });
  }

  private serverError(pool: Pool, message: string) {
    this.log?.log({
      service: 'pooler',
      level: 'error',
      event: 'pooler.server_error',
      message: `Pool ${pool.user}@${pool.database}: ${message}`,
      data: { user: pool.user, database: pool.database, mode: pool.mode },
    });
  }

  private idOf(p: Pool) {
    return createHash('sha256').update(p.key).digest('hex').slice(0, 16);
  }

  stats(): PoolerStats {
    const p = this.cfg.pooler;
    return {
      enabled: this.enabled,
      ports: { ...this.ports },
      tls: Boolean(this.secure),
      settings: {
        pool_size: p.poolSize,
        max_client_connections: p.maxClients,
        query_wait_timeout_s: p.queryWaitTimeoutSec,
        server_idle_timeout_s: p.serverIdleTimeoutSec,
        server_lifetime_s: p.serverLifetimeSec,
      },
      clients: this.clients.size,
      auth_failures: this.authFailures,
      refused: this.refused,
      bans: this.bans(),
      pools: [...this.pools.values()].map((pool) => {
        const active = [...pool.all].filter((s) => s.client).length;
        return {
          id: this.idOf(pool),
          user: pool.user,
          database: pool.database,
          mode: pool.mode,
          settings: Object.fromEntries(pool.startup),
          clients: {
            total: pool.clients.size,
            active: [...pool.clients].filter((c) => c.server).length,
            waiting: pool.waiting.length,
          },
          servers: { total: pool.all.size, active, idle: pool.idle.length, connecting: pool.connecting },
          transactions: pool.stats.transactions,
          queries: pool.stats.queries,
          bytes_in: pool.stats.bytesIn,
          bytes_out: pool.stats.bytesOut,
          waits: pool.stats.waits,
          avg_wait_ms: pool.stats.waits ? Math.round(pool.stats.waitMs / pool.stats.waits) : 0,
          max_wait_ms: pool.stats.maxWaitMs,
          timeouts: pool.stats.timeouts,
          server_connects: pool.stats.serverConnects,
          server_errors: pool.stats.serverErrors,
        };
      }),
    };
  }
}
