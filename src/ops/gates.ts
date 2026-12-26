import { isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import type { Ctx } from '../context.js';
import { apiLoginProblem } from '../db/index.js';
import { tlsStatus } from '../db/tls.js';
import { verifyPassword } from '../auth/password.js';
import { sanitize, SECRET_KEY } from '../observability/bundle.js';
import { analyze } from '../schema/advisor.js';
import { typeOf } from '../schema/lints.js';
import { estimateEntropyBits, levelCounts } from '../sentinel/auditor.js';
import { VERSION } from '../version.js';

/**
 * Deployment security gates: one machine-readable answer to "is this installation ready for
 * production?", for deployment tools and CI. Served by GET /admin/v1/gates and printed by
 * `bauta gates`. The document's shape is a stable contract (docs/security.md#deployment-security-gates):
 * fields are only ever added; a change to an existing field raises GATES_SCHEMA_VERSION.
 *
 * Each gate says pass, fail, warn or unknown, with the evidence it looked at and how to fix it.
 * "unknown" means the check could not tell from where it runs; it never guesses "pass".
 */

export const GATES_SCHEMA_VERSION = 1;

export type GateStatus = 'pass' | 'fail' | 'warn' | 'unknown';

export interface Gate {
  id: string;
  title: string;
  status: GateStatus;
  evidence: string[];
  fix: string | null;
  /** Set when the operator accepted this gate's result (accept=<id>): status is then pass. */
  accepted?: boolean;
  /** With accepted: what the check found. */
  original_status?: GateStatus;
}

export interface GatesDocument {
  schema_version: number;
  kind: 'bauta.gates';
  bauta_version: string;
  checked_at: string;
  environment: string;
  url: string;
  /** fail if any gate fails, else warn if any warns, else unknown if any is unknown, else pass. */
  result: GateStatus;
  summary: Record<GateStatus, number>;
  gates: Gate[];
}

/** Every gate id, in the order the document lists them. */
export const GATE_IDS = [
  'database-role',
  'database-network-exposure',
  'rls-advisor',
  'secrets-in-logs',
  'tls',
  'weak-credentials',
  'backups',
  'sentinel',
  'api-login-role',
  'audit-log-append-only',
] as const;

const gate = (id: string, title: string, status: GateStatus, evidence: string[], fix: string | null = null): Gate => ({
  id,
  title,
  status,
  evidence,
  fix: status === 'pass' ? null : fix,
});

/** Run every gate. `accept` lists gate ids whose non-passing result the operator accepts. */
export async function runGates(ctx: Ctx, opts: { accept?: string[] } = {}): Promise<GatesDocument> {
  const checks: [string, string, () => Promise<Gate>][] = [
    ['database-role', 'BautaBase logs in to the database as a non-superuser role', () => databaseRole(ctx)],
    ['database-network-exposure', 'The database is not reachable from the internet', () => networkExposure(ctx)],
    ['rls-advisor', 'No security errors from the advisor (row level security)', () => rlsAdvisor(ctx)],
    ['secrets-in-logs', 'No secrets in recent logs or in configuration dumps', () => secretsInLogs(ctx)],
    ['tls', 'The public URL is served over valid HTTPS', () => publicTls(ctx)],
    ['weak-credentials', 'No default or weak credentials', () => weakCredentials(ctx)],
    ['backups', 'Backups are scheduled and the latest restore test passed', () => backupsGate(ctx)],
    ['sentinel', 'Sentinel (WAF, rate limits, posture audit) is running', () => sentinelGate(ctx)],
    ['api-login-role', 'API requests use a safe login role (DATABASE_API_URL)', () => apiLoginRole(ctx)],
    ['audit-log-append-only', 'The audit log is append-only', () => auditLogAppendOnly(ctx)],
  ];
  const accept = new Set(opts.accept ?? []);
  const gates = await Promise.all(
    checks.map(async ([id, title, fn]) => {
      let g: Gate;
      try {
        g = await fn();
      } catch (e) {
        g = gate(
          id,
          title,
          'unknown',
          [`The check could not run: ${(e as Error).message}`],
          'Run it again; check the server log.',
        );
      }
      g.title = title;
      if (accept.has(id) && g.status !== 'pass') {
        g.evidence.push(`Accepted by the operator (accept=${id}); the check found: ${g.status}.`);
        g.original_status = g.status;
        g.status = 'pass';
        g.accepted = true;
      }
      return g;
    }),
  );
  const summary: Record<GateStatus, number> = { pass: 0, fail: 0, warn: 0, unknown: 0 };
  for (const g of gates) summary[g.status]++;
  const result: GateStatus = summary.fail ? 'fail' : summary.warn ? 'warn' : summary.unknown ? 'unknown' : 'pass';
  return {
    schema_version: GATES_SCHEMA_VERSION,
    kind: 'bauta.gates',
    bauta_version: VERSION,
    checked_at: new Date().toISOString(),
    environment: ctx.cfg.env,
    url: ctx.cfg.auth.externalUrl,
    result,
    summary,
    gates,
  };
}

const rows = async <T>(ctx: Ctx, sql: string, values: unknown[] = []) => (await ctx.db.query(sql, values)).rows as T[];

// ---------------------------------------------------------------------------- database role

async function databaseRole(ctx: Ctx): Promise<Gate> {
  const [r] = await rows<{ me: string; rolsuper: boolean; rolbypassrls: boolean; rolcreaterole: boolean }>(
    ctx,
    `SELECT current_user AS me, rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = current_user`,
  );
  const ev = [
    `Connected as ${r.me} (superuser: ${r.rolsuper}, bypassrls: ${r.rolbypassrls}, createrole: ${r.rolcreaterole}).`,
  ];
  return gate(
    'database-role',
    '',
    r.rolsuper ? 'fail' : 'pass',
    ev,
    'Create a dedicated owner role with scripts/bootstrap-roles.sql (bauta deploy init does) and use it in DATABASE_URL.',
  );
}

// ---------------------------------------------------------------------------- network exposure

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '::1']);

/** Loopback, private (RFC 1918, unique local) or link-local. */
export function isPrivateAddress(a: string): boolean {
  const v = isIP(a);
  if (v === 4) {
    const [x, y] = a.split('.').map(Number);
    return (
      x === 10 || x === 127 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254)
    );
  }
  if (v === 6) {
    const s = a.toLowerCase();
    if (s.startsWith('::ffff:')) return isPrivateAddress(s.slice(7));
    return s === '::1' || /^f[cd]/.test(s) || /^fe[89ab]/.test(s);
  }
  return false;
}

interface HbaRule {
  line_number: number;
  type: string;
  address: string | null;
  netmask: string | null;
  auth_method: string;
}

/** pg_hba rules for TCP connections that don't reject, and whether each allows any address. */
function hostRules(hba: HbaRule[]) {
  return hba
    .filter((r) => r.type.startsWith('host') && r.auth_method !== 'reject')
    .map((r) => {
      const a = r.address ?? '';
      const wide =
        a === 'all' ||
        ((a === '0.0.0.0' || a === '::') && (r.netmask === '0.0.0.0' || r.netmask === '::' || !r.netmask));
      const special = a === 'samehost' || a === 'samenet';
      const local = special || (isIP(a) > 0 && isPrivateAddress(a));
      return { ...r, wide, public: !wide && !local };
    });
}

/** pg_hba_file_rules, or null when this role may not read it (only superusers by default). */
async function readHba(ctx: Ctx): Promise<HbaRule[] | null> {
  try {
    return await rows<HbaRule>(
      ctx,
      `SELECT line_number, type, address, netmask, auth_method FROM pg_hba_file_rules WHERE error IS NULL`,
    );
  } catch {
    return null;
  }
}

async function networkExposure(ctx: Ctx): Promise<Gate> {
  const [s] = await rows<{ listen: string; addr: string | null; port: number | null }>(
    ctx,
    `SELECT current_setting('listen_addresses') AS listen, host(inet_server_addr()) AS addr, inet_server_port() AS port`,
  );
  const listen = s.listen
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  const ev = [`listen_addresses = '${s.listen}'.`];
  ev.push(
    s.addr ? `Bauta reaches PostgreSQL at ${s.addr}:${s.port}.` : 'BautaBase reaches PostgreSQL over a Unix socket.',
  );
  const fix =
    'Keep port 5432 on a private network: do not publish it (no ports: mapping in docker-compose.yml, or bind it to a private address), firewall it, and limit pg_hba.conf host lines to private ranges. If public access is intended, accept this gate (accept=database-network-exposure).';
  if (listen.every((a) => LOOPBACK_NAMES.has(a)))
    return gate('database-network-exposure', '', 'pass', [...ev, 'PostgreSQL only listens on loopback addresses.']);
  const addrPublic = !!s.addr && !isPrivateAddress(s.addr);
  const hba = await readHba(ctx);
  if (!hba) {
    ev.push('pg_hba.conf rules are not readable by this role (only superusers can read pg_hba_file_rules).');
    if (addrPublic)
      return gate(
        'database-network-exposure',
        '',
        'fail',
        [...ev, `${s.addr} is a public address, and PostgreSQL listens beyond loopback.`],
        fix,
      );
    ev.push(
      'PostgreSQL listens beyond loopback at a private address; whether that port is also published to the internet (Docker port mapping, firewall) cannot be seen from the database connection.',
    );
    return gate('database-network-exposure', '', 'unknown', ev, fix);
  }
  const rules = hostRules(hba);
  const wide = rules.filter((r) => r.wide);
  const pub = rules.filter((r) => r.public);
  if (wide.length) {
    ev.push(
      `pg_hba.conf accepts TCP connections from any address (line${wide.length > 1 ? 's' : ''} ${wide.map((r) => r.line_number).join(', ')}).`,
    );
    if (addrPublic)
      return gate('database-network-exposure', '', 'fail', [...ev, `${s.addr} is a public address.`], fix);
    ev.push('Only a firewall or the container network keeps it private; BautaBase cannot see those.');
    return gate('database-network-exposure', '', 'warn', ev, fix);
  }
  if (pub.length) {
    ev.push(
      `pg_hba.conf accepts TCP connections from public addresses: ${pub.map((r) => `${r.address}${r.netmask ? `/${r.netmask}` : ''} (line ${r.line_number})`).join(', ')}.`,
    );
    return gate('database-network-exposure', '', 'warn', ev, fix);
  }
  ev.push('pg_hba.conf only accepts TCP connections from loopback and private addresses.');
  return gate('database-network-exposure', '', 'pass', ev);
}

// ---------------------------------------------------------------------------- advisor

async function rlsAdvisor(ctx: Ctx): Promise<Gate> {
  const findings = await analyze(ctx.db, { cfg: ctx.cfg, poolMax: ctx.cfg.dbPoolMax });
  const errors = findings.filter((f) => f.level === 'error' && typeOf(f.kind, f.category) === 'security');
  const ev = [`The security advisor reports ${errors.length} error${errors.length === 1 ? '' : 's'}.`];
  for (const f of errors.slice(0, 20)) ev.push(`${f.kind}${f.object ? ` ${f.object}` : ''}: ${f.title}`);
  if (errors.length > 20) ev.push(`… and ${errors.length - 20} more (Studio → Advisors → Security).`);
  return gate(
    'rls-advisor',
    '',
    errors.length ? 'fail' : 'pass',
    ev,
    'Fix each finding (Studio → Advisors → Security shows the SQL), e.g. ALTER TABLE … ENABLE ROW LEVEL SECURITY and add policies.',
  );
}

// ---------------------------------------------------------------------------- secrets in logs

/** Key-like patterns. Each is matched in JavaScript; a combined form prefilters rows in SQL. */
export const SECRET_PATTERNS: { name: string; sql: string; re: RegExp }[] = [
  {
    name: 'jwt',
    sql: 'eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}',
    re: /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  },
  { name: 'bauta_access_token', sql: 'stp_pat_[A-Za-z0-9_-]{20,}', re: /stp_pat_[A-Za-z0-9_-]{20,}/ },
  { name: 'bauta_secret_key', sql: 'bauta_secret_[A-Za-z0-9_-]{20,}', re: /bauta_secret_[A-Za-z0-9_-]{20,}/ },
  { name: 'private_key', sql: '-----BEGIN [A-Z ]*PRIVATE KEY-----', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'aws_access_key', sql: '(AKIA|ASIA)[0-9A-Z]{16}', re: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/ },
  {
    name: 'url_password',
    sql: '[a-z][a-z0-9+.-]*://[^:/@ "]+:[^@ "/]+@',
    re: /[a-z][a-z0-9+.-]*:\/\/[^:/@\s"]+:(?!\[redacted\]@)[^@\s"/]+@/i,
  },
  {
    name: 'credential_assignment',
    sql: '(password|passwd|secret|private_key|access_token|refresh_token)\\\\?"?[ ]*[:=][ ]*\\\\?"?[A-Za-z0-9+/_=-]{16,}',
    re: /(password|passwd|secret|private_key|access_token|refresh_token)\\?"?\s*[:=]\s*\\?"?[A-Za-z0-9+/_=-]{16,}/i,
  },
];

/** The configured secret values (JWT secret, vault key, passwords in URLs, S3 keys...), 8+ characters. */
export function configuredSecrets(cfg: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, key: string) => {
    if (typeof v === 'string') {
      if (SECRET_KEY.test(key) && v.length >= 8 && !/^-----BEGIN PUBLIC KEY/.test(v)) out.add(v);
      for (const m of v.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[^:/@\s]+:([^@\s]+)@/gi))
        if (m[1].length >= 8) out.add(decodeURIComponent(m[1]));
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, k);
  };
  walk(cfg, '');
  return [...out];
}

async function secretsInLogs(ctx: Ctx): Promise<Gate> {
  const secrets = configuredSecrets(ctx.cfg);
  const combined = SECRET_PATTERNS.map((p) => `(${p.sql})`).join('|');
  const ev: string[] = [];
  const hits = new Map<string, string[]>();
  const record = (where: string, text: string) => {
    for (const p of SECRET_PATTERNS) if (p.re.test(text)) hits.set(p.name, [...(hits.get(p.name) ?? []), where]);
    if (secrets.some((s) => text.includes(s)))
      hits.set('configured_secret', [...(hits.get('configured_secret') ?? []), where]);
  };
  // The prefilter: any pattern, or a configured secret's exact value.
  const scan = async (table: string, text: string, time: string) => {
    const params: unknown[] = [combined, ...secrets];
    const literal = secrets.map((_, i) => `OR strpos(t, $${i + 2}) > 0`).join(' ');
    const found = await rows<{ id: string; t: string }>(
      ctx,
      `SELECT id::text, t FROM (SELECT id, ${text} AS t FROM ${table} WHERE ${time} > now() - interval '24 hours'
          ORDER BY id DESC LIMIT 20000) x
        WHERE t ~ $1 ${literal} LIMIT 500`,
      params,
    );
    const [{ n }] = await rows<{ n: number }>(
      ctx,
      `SELECT count(*)::int AS n FROM (SELECT 1 FROM ${table} WHERE ${time} > now() - interval '24 hours' LIMIT 20000) x`,
    );
    ev.push(`Scanned ${n} ${table} row${n === 1 ? '' : 's'} from the last 24 hours.`);
    for (const r of found) record(`${table}#${r.id}`, r.t);
  };
  await scan('bauta.logs', `concat_ws(' ', path, message, user_agent, data::text)`, 'at');
  await scan('bauta.function_logs', `concat_ws(' ', path, error, logs::text)`, 'at');
  // What an operator shares: the support bundle's configuration and the diagnostics.
  const bundle = JSON.stringify(sanitize(ctx.cfg));
  if (secrets.some((s) => bundle.includes(s))) hits.set('configuration_dump', ['support bundle config.json']);
  ev.push(
    `Checked that the support bundle's configuration dump redacts all ${secrets.length} configured secret value${secrets.length === 1 ? '' : 's'}.`,
  );
  if (!hits.size) return gate('secrets-in-logs', '', 'pass', ev);
  for (const [name, where] of hits)
    ev.push(`${name}: ${where.slice(0, 10).join(', ')}${where.length > 10 ? ` and ${where.length - 10} more` : ''}.`);
  return gate(
    'secrets-in-logs',
    '',
    'fail',
    ev,
    'Find what wrote each entry (Studio → Logs, by id) and stop logging the value; rotate every credential that appeared (a log is read by more people than the secret was meant for). Log rows age out after LOG_RETENTION_DAYS.',
  );
}

// ---------------------------------------------------------------------------- TLS

export interface TlsResult {
  status: GateStatus;
  evidence: string[];
}

/** Connect to an https:// URL with certificate verification and read the certificate's validity. */
export function checkTls(url: string, timeoutMs = 8000): Promise<TlsResult> {
  const u = new URL(url);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port || 443);
  return new Promise((resolve) => {
    const s = tlsConnect({ host, port, servername: isIP(host) ? undefined : host, rejectUnauthorized: true });
    const timer = setTimeout(() => {
      s.destroy();
      resolve({ status: 'unknown', evidence: [`No TLS answer from ${host}:${port} within ${timeoutMs / 1000} s.`] });
    }, timeoutMs);
    s.once('secureConnect', () => {
      clearTimeout(timer);
      const c = s.getPeerCertificate();
      const proto = s.getProtocol();
      s.destroy();
      const days = Math.floor((Date.parse(c.valid_to) - Date.now()) / 86_400_000);
      const ev = [
        `${host}:${port} presents a valid certificate for ${String(c.subject?.CN ?? host)}, issued by ${String(c.issuer?.O ?? c.issuer?.CN ?? '?')} (${proto}).`,
        `It expires ${new Date(c.valid_to).toISOString()} (in ${days} days).`,
      ];
      resolve({ status: days < 14 ? 'warn' : 'pass', evidence: ev });
    });
    s.once('error', (e: Error & { code?: string }) => {
      clearTimeout(timer);
      const unreachable = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'];
      resolve(
        unreachable.includes(e.code ?? '')
          ? { status: 'unknown', evidence: [`Could not reach ${host}:${port}: ${e.code}.`] }
          : {
              status: 'fail',
              evidence: [`TLS to ${host}:${port} failed: ${e.code ? `${e.code}: ` : ''}${e.message}.`],
            },
      );
    });
  });
}

const TLS_FIX =
  'Serve BautaBase behind HTTPS with a certificate from a public CA (bauta deploy init sets up Caddy with Let’s Encrypt) and set API_EXTERNAL_URL to the https:// address.';

async function publicTls(ctx: Ctx): Promise<Gate> {
  const url = ctx.cfg.auth.externalUrl;
  const ev: string[] = [];
  let status: GateStatus;
  if (!url.startsWith('https://')) {
    status = 'fail';
    ev.push(`API_EXTERNAL_URL is ${url}: not HTTPS.`);
  } else {
    const r = await checkTls(url);
    status = r.status;
    ev.push(...r.evidence.map((e) => `From the server: ${e}`));
    if (r.status === 'unknown') ev.push('Run `bauta gates --remote` from outside to check it from the internet.');
  }
  // The database connection: encrypted, or local to this machine.
  const db = await tlsStatus(ctx.db, ctx.cfg.databaseUrl).catch(() => null);
  if (db) {
    if (db.connection.encrypted) ev.push(`The database connection is encrypted (${db.connection.protocol}).`);
    else if (db.connection.local) ev.push('The database connection is local (not encrypted, not on a network).');
    else {
      ev.push(`The database connection to ${db.connection.host} is not encrypted.`);
      if (status === 'pass') status = 'warn';
    }
  }
  return gate(
    'tls',
    '',
    status,
    ev,
    status === 'warn' && url.startsWith('https://')
      ? `${TLS_FIX} Renew the certificate if it expires soon; for the database, add sslmode=verify-full to DATABASE_URL and set DATABASE_REQUIRE_TLS=true.`
      : TLS_FIX,
  );
}

// ---------------------------------------------------------------------------- weak credentials

/** Passwords that installers, examples and people use; checked against what can be checked. */
const COMMON_PASSWORDS = [
  'postgres',
  'password',
  'changeme',
  'admin',
  'admin123',
  'secret',
  'bauta',
  'supabase',
  'root',
  '12345678',
  'password123',
  'letmein',
  'qwerty123',
];

function urlCredential(name: string, url: string | undefined, problems: string[], ev: string[]) {
  if (!url) return;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return;
  }
  const user = decodeURIComponent(u.username);
  const pw = decodeURIComponent(u.password);
  if (!pw) {
    ev.push(`${name} has no password (peer, trust, certificate or .pgpass authentication).`);
    return;
  }
  if (COMMON_PASSWORDS.includes(pw.toLowerCase()) || pw === user) problems.push(`${name} uses a default password.`);
  else if (pw.length < 16 || estimateEntropyBits(pw) < 64) problems.push(`${name}'s password is short or guessable.`);
  else ev.push(`${name}'s password is long and random-looking.`);
}

async function weakCredentials(ctx: Ctx): Promise<Gate> {
  const cfg = ctx.cfg;
  const problems: string[] = [];
  const ev: string[] = [];
  if (cfg.jwtSecretIsEphemeral) problems.push('BAUTA_JWT_SECRET is not set (a random secret is used each start).');
  else if (estimateEntropyBits(cfg.jwtSecret) < 128) problems.push('BAUTA_JWT_SECRET looks guessable.');
  else ev.push('BAUTA_JWT_SECRET is long and random-looking.');
  urlCredential('DATABASE_URL', cfg.databaseUrl, problems, ev);
  urlCredential('DATABASE_API_URL', cfg.databaseApiUrl, problems, ev);
  // Database roles: md5 hashes of common passwords, and roles that log in without one. Only
  // superusers can read pg_authid.
  const roles = await rows<{ rolname: string; nopw: boolean; md5: boolean; common: boolean }>(
    ctx,
    `SELECT rolname, rolpassword IS NULL AS nopw, rolpassword LIKE 'md5%' AS md5,
            rolpassword = ANY (SELECT 'md5' || md5(p || rolname) FROM unnest($1::text[]) AS p) AS common
       FROM pg_authid WHERE rolcanlogin`,
    [COMMON_PASSWORDS],
  ).catch(() => null);
  if (!roles) ev.push('Database role passwords are not readable by this role (pg_authid needs a superuser).');
  else {
    const common = roles.filter((r) => r.common).map((r) => r.rolname);
    if (common.length)
      problems.push(`Database role${common.length > 1 ? 's' : ''} ${common.join(', ')} use a default password.`);
    const md5 = roles.filter((r) => r.md5 && !r.common).map((r) => r.rolname);
    if (md5.length) ev.push(`Roles with MD5 password hashes (prefer SCRAM): ${md5.join(', ')}.`);
    ev.push(
      `Checked ${roles.length} login role${roles.length === 1 ? '' : 's'} against common passwords (MD5 hashes only; SCRAM hashes cannot be tested).`,
    );
  }
  const hba = await readHba(ctx);
  if (hba) {
    const trust = hba.filter(
      (r) => r.type.startsWith('host') && r.auth_method === 'trust' && !(r.address && LOOPBACK_NAMES.has(r.address)),
    );
    const remote = trust.filter((r) => !(r.address?.startsWith('127.') || r.address === '::1'));
    if (remote.length)
      problems.push(
        `pg_hba.conf lets anyone log in without a password from ${remote.map((r) => `${r.address ?? '?'} (line ${r.line_number})`).join(', ')}.`,
      );
  }
  // Studio owners and admins with a common password.
  const members = await rows<{ email: string; password_hash: string }>(
    ctx,
    `SELECT email, password_hash FROM bauta.admin_members
      WHERE status = 'active' AND role IN ('owner', 'admin') AND password_hash IS NOT NULL ORDER BY email LIMIT 20`,
  ).catch(() => []);
  const weakMembers: string[] = [];
  for (const m of members)
    for (const pw of COMMON_PASSWORDS)
      if (await verifyPassword(pw, m.password_hash).catch(() => false)) {
        weakMembers.push(m.email);
        break;
      }
  if (weakMembers.length)
    problems.push(`Studio owner/admin accounts with a common password: ${weakMembers.join(', ')}.`);
  ev.push(
    `Checked ${members.length} Studio owner/admin account${members.length === 1 ? '' : 's'} against common passwords; Studio has no built-in account.`,
  );
  return gate(
    'weak-credentials',
    '',
    problems.length ? 'fail' : 'pass',
    [...problems, ...ev],
    'Replace each default or weak credential with a random one (openssl rand -base64 48); for database roles: ALTER ROLE … PASSWORD with password_encryption = scram-sha-256; remove trust lines from pg_hba.conf.',
  );
}

// ---------------------------------------------------------------------------- backups

async function backupsGate(ctx: Ctx): Promise<Gate> {
  const bk = ctx.cfg.backups;
  const fix =
    'Set BACKUP_SCHEDULE (e.g. @daily) and BACKUP_DIR, give the database role CREATEDB so backups are test-restored, take a backup and check that its verification passes (Studio → Backups).';
  if (!bk.enabled || !bk.schedule)
    return gate('backups', '', 'fail', ['Scheduled backups are off (BACKUP_SCHEDULE).'], fix);
  const ev = [`Backups run on the schedule ${bk.schedule} into ${bk.dir}.`];
  ev.push(bk.s3 ? 'Off-site copies are configured (BACKUP_S3_*).' : 'No off-site copy is configured (BACKUP_S3_*).');
  ev.push(bk.encryptionKey ? 'Backups are encrypted.' : 'Backups are not encrypted (BACKUP_ENCRYPTION_KEY).');
  const service = ctx.auditor.backups;
  if (!service)
    return gate('backups', '', 'unknown', [...ev, 'The backup service is not running on this server.'], fix);
  await service.refreshStats();
  const s = service.stats;
  if (!s.lastSuccessAt) return gate('backups', '', 'fail', [...ev, 'No backup has completed yet.'], fix);
  const ageH = Math.round((Date.now() - s.lastSuccessAt) / 3_600_000);
  ev.push(`The latest completed backup started ${new Date(s.lastSuccessAt).toISOString()} (${ageH} hours ago).`);
  if (s.lastVerifyStatus !== 'passed') {
    ev.push(
      s.lastVerifyStatus === null
        ? 'No backup has been test-restored.'
        : `The latest restore test ${s.lastVerifyStatus === 'failed' ? 'failed' : 'was skipped'}.`,
    );
    return gate('backups', '', 'fail', ev, fix);
  }
  ev.push('The latest restore test passed.');
  if (bk.schedule === '@daily' && ageH > 48)
    return gate('backups', '', 'warn', [...ev, 'Scheduled backups seem to be failing.'], fix);
  return gate('backups', '', 'pass', ev);
}

// ---------------------------------------------------------------------------- sentinel

async function sentinelGate(ctx: Ctx): Promise<Gate> {
  const fix = 'Unset SENTINEL_ENABLED=false and restart; the posture audit runs every SENTINEL_AUDIT_INTERVAL seconds.';
  if (!ctx.cfg.sentinel.enabled) return gate('sentinel', '', 'fail', ['SENTINEL_ENABLED is false.'], fix);
  // Without a licence Sentinel is off on a self-hosted installation; that is allowed (the built-in
  // protections run), so it is a warning, not a failure.
  const lic = ctx.sentinelLicence?.current;
  if (lic && !lic.active)
    return gate('sentinel', '', 'warn', [lic.message], 'Activate a licence in Studio → Settings → Licence.');
  const rules = ctx.sentinel.allRules.length;
  const ev = [`Sentinel is enabled with ${rules} rules loaded.`];
  if (!rules) return gate('sentinel', '', 'fail', [...ev, 'No rules are loaded.'], fix);
  // Checked live, not from the last audit: with several servers the shared counter store is required.
  const co = ctx.auditor.coordination;
  if (co) {
    const servers = co.coordinator.servers;
    ev.push(`${servers} server(s) seen in the last minute; security counters are kept in ${co.counters.store}.`);
    if (co.counters.store === 'memory' && servers > 1)
      return gate(
        'sentinel',
        '',
        'fail',
        [...ev, `With SENTINEL_STORE=memory each server counts alone: every limit allows ${servers} times as much.`],
        'Remove SENTINEL_STORE=memory on every server (postgres, the default, shares the counters), or use SENTINEL_STORE=redis with REDIS_URL.',
      );
  }
  const a = ctx.auditor;
  if (!a.lastRunAt)
    return gate('sentinel', '', 'warn', [...ev, 'The posture audit has not run yet on this server.'], fix);
  const age = (Date.now() - a.lastRunAt.getTime()) / 1000;
  const c = levelCounts(a.lastFindings);
  ev.push(
    `The posture audit last ran ${a.lastRunAt.toISOString()}: ${c.critical} critical, ${c.high} high, ${c.medium} medium finding(s).`,
  );
  if (age > 2 * ctx.cfg.sentinel.auditIntervalSec + 300)
    return gate('sentinel', '', 'warn', [...ev, 'The posture audit is overdue.'], fix);
  if (c.critical)
    return gate(
      'sentinel',
      '',
      'warn',
      [
        ...ev,
        `Critical: ${a.lastFindings
          .filter((f) => f.level === 'critical')
          .map((f) => f.id)
          .join(', ')}.`,
      ],
      'Fix the critical findings in Studio → Security → Posture.',
    );
  return gate('sentinel', '', 'pass', ev);
}

// ---------------------------------------------------------------------------- API login role

async function apiLoginRole(ctx: Ctx): Promise<Gate> {
  if (!ctx.cfg.databaseApiUrl)
    return gate(
      'api-login-role',
      '',
      'fail',
      ['DATABASE_API_URL is not set: anon and authenticated requests run on the project owner’s connection.'],
      'Create a login role that is only a member of anon and authenticated and owns nothing (bauta deploy init creates bauta_api), and set DATABASE_API_URL to it.',
    );
  const problem = await apiLoginProblem(ctx.db);
  const user = (() => {
    try {
      return decodeURIComponent(new URL(ctx.cfg.databaseApiUrl).username);
    } catch {
      return '?';
    }
  })();
  return problem
    ? gate(
        'api-login-role',
        '',
        'fail',
        [`DATABASE_API_URL (${user}): ${problem}.`],
        'Fix the role as the evidence says; the server also refuses to start with it.',
      )
    : gate('api-login-role', '', 'pass', [
        `DATABASE_API_URL logs in as ${user}: a member of anon and authenticated only, owning nothing.`,
      ]);
}

// ---------------------------------------------------------------------------- audit log

async function auditLogAppendOnly(ctx: Ctx): Promise<Gate> {
  const fix =
    'Restore the trigger: CREATE TRIGGER audit_log_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON bauta.audit_log FOR EACH STATEMENT EXECUTE FUNCTION bauta.audit_log_immutable(); (or ALTER TABLE bauta.audit_log ENABLE TRIGGER audit_log_immutable). Ship the log to external storage for a copy a database superuser cannot change.';
  const [t] = await rows<{ enabled: string; def: string; body: string | null }>(
    ctx,
    `SELECT t.tgenabled::text AS enabled, pg_get_triggerdef(t.oid) AS def, p.prosrc AS body
       FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE t.tgrelid = to_regclass('bauta.audit_log') AND t.tgname = 'audit_log_immutable'`,
  );
  if (!t)
    return gate(
      'audit-log-append-only',
      '',
      'fail',
      ['The trigger audit_log_immutable on bauta.audit_log is missing.'],
      fix,
    );
  const ev: string[] = [];
  const problems: string[] = [];
  if (t.enabled === 'D') problems.push('The trigger audit_log_immutable is disabled.');
  for (const op of ['UPDATE', 'DELETE', 'TRUNCATE'])
    if (!new RegExp(`\\b${op}\\b`).test(t.def)) problems.push(`The trigger does not cover ${op}.`);
  if (!/RAISE\s+EXCEPTION/i.test(t.body ?? '')) problems.push('The trigger function no longer raises an error.');
  if (problems.length) return gate('audit-log-append-only', '', 'fail', problems, fix);
  ev.push('bauta.audit_log has the enabled trigger audit_log_immutable: UPDATE, DELETE and TRUNCATE raise an error.');
  ev.push('A database superuser can still drop the trigger.');
  return gate('audit-log-append-only', '', 'pass', ev);
}
