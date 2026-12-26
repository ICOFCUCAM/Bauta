import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as httpsServer } from 'node:https';
import pg from 'pg';
import { main } from '../../src/cli/index.js';
import { checkTls, configuredSecrets, GATE_IDS, type GatesDocument } from '../../src/ops/gates.js';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

/** Deployment security gates: GET /admin/v1/gates and `bauta gates` (a stable JSON contract). */
const DB = 'bauta_test_security_gates';
let s: Server;
let service: string;
const saved = { ...process.env };

before(async () => {
  s = await freshServer(DB);
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s?.close();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

const gates = async (query = '') => {
  const r = await s.app.inject({ url: `/admin/v1/gates${query}`, headers: { apikey: service } });
  assert.equal(r.statusCode, 200, r.body);
  return JSON.parse(r.body) as GatesDocument;
};
const byId = (d: GatesDocument, id: string) => d.gates.find((g) => g.id === id)!;

test('the document has a schema version, every gate, and honest results for a test server', async () => {
  await s.ctx.auditor.runAndRecord();
  const d = await gates();
  assert.equal(d.schema_version, 1);
  assert.equal(d.kind, 'bauta.gates');
  assert.deepEqual(
    d.gates.map((g) => g.id),
    [...GATE_IDS],
  );
  for (const g of d.gates) {
    assert.ok(['pass', 'fail', 'warn', 'unknown'].includes(g.status), g.id);
    assert.ok(Array.isArray(g.evidence) && g.evidence.length > 0, `${g.id} has evidence`);
    assert.ok(g.status === 'pass' ? g.fix === null : typeof g.fix === 'string', `${g.id} fix`);
  }
  assert.equal(d.summary.pass + d.summary.fail + d.summary.warn + d.summary.unknown, GATE_IDS.length);
  // The test server connects as postgres, over http, without backups or an API login role.
  assert.equal(byId(d, 'database-role').status, 'fail');
  assert.equal(byId(d, 'tls').status, 'fail');
  assert.match(byId(d, 'tls').evidence.join(' '), /not HTTPS/);
  assert.equal(byId(d, 'backups').status, 'fail');
  assert.equal(byId(d, 'api-login-role').status, 'fail');
  assert.equal(d.result, 'fail');
  // A cluster listening on localhost only passes. CI's container listens on every address, and only its
  // network keeps it private, which BautaBase can't see: that is a warning, never a pass.
  const listen = (await s.ctx.db.query(`SHOW listen_addresses`)).rows[0].listen_addresses as string;
  const localOnly = listen.split(',').every((a) => ['localhost', '127.0.0.1', '::1', ''].includes(a.trim()));
  assert.equal(
    byId(d, 'database-network-exposure').status,
    localOnly ? 'pass' : 'warn',
    byId(d, 'database-network-exposure').evidence.join(' '),
  );
  assert.equal(byId(d, 'audit-log-append-only').status, 'pass');
  // PostgreSQL 14 is past its end of life (November 2026): the advisor reports that, so the gate fails.
  const major = (await s.ctx.db.query(`SELECT current_setting('server_version_num')::int / 10000 AS m`)).rows[0].m;
  assert.equal(byId(d, 'rls-advisor').status, major < 15 ? 'fail' : 'pass', byId(d, 'rls-advisor').evidence.join(' '));
  if (major < 15) assert.match(byId(d, 'rls-advisor').evidence.join(' '), /postgres_major_unsupported/);
  assert.equal(byId(d, 'secrets-in-logs').status, 'pass', byId(d, 'secrets-in-logs').evidence.join(' '));
  assert.equal(byId(d, 'sentinel').status, 'pass', byId(d, 'sentinel').evidence.join(' '));
  // Trust lines for 127.0.0.1 only are not a remote password-less login, and pass. CI's container
  // trusts every address (POSTGRES_HOST_AUTH_METHOD=trust): that is one, and the gate must fail.
  const open = await s.ctx.db.query(
    `SELECT count(*)::int AS n FROM pg_hba_file_rules
      WHERE auth_method = 'trust' AND type <> 'local' AND NOT ('replication' = ANY (database))
        AND coalesce(address, 'all') NOT IN ('127.0.0.1', '::1', 'localhost')`,
  );
  assert.equal(
    byId(d, 'weak-credentials').status,
    open.rows[0].n > 0 ? 'fail' : 'pass',
    byId(d, 'weak-credentials').evidence.join(' '),
  );
});

test('gates fail on an exposed table, a logged secret, a disabled audit trigger and a default password', async () => {
  await s.ctx.db.query(`CREATE TABLE public.gate_open (id int); GRANT SELECT ON public.gate_open TO anon`);
  const jwt = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(
    `INSERT INTO bauta.logs (service, event, message, data) VALUES ('api', 'http', 'debug', $1),
       ('system', 'x', $2, '{}')`,
    [JSON.stringify({ authorization: `Bearer ${jwt}` }), `connecting to postgres://app:hunter2-but-longer@db/app`],
  );
  await s.ctx.db.query(`ALTER TABLE bauta.audit_log DISABLE TRIGGER audit_log_immutable`);
  await s.ctx.db.query(`DROP ROLE IF EXISTS gate_weak; CREATE ROLE gate_weak LOGIN`);
  await s.ctx.db.query(`SET password_encryption = 'md5'; ALTER ROLE gate_weak PASSWORD 'postgres'`);
  try {
    const d = await gates();
    const rls = byId(d, 'rls-advisor');
    assert.equal(rls.status, 'fail');
    assert.match(rls.evidence.join(' '), /gate_open/);
    const sec = byId(d, 'secrets-in-logs');
    assert.equal(sec.status, 'fail');
    const ev = sec.evidence.join(' ');
    assert.match(ev, /jwt: bauta\.logs#\d+/);
    assert.match(ev, /url_password: bauta\.logs#\d+/);
    assert.ok(!ev.includes(jwt) && !ev.includes('hunter2'), 'the evidence never repeats the secret');
    assert.equal(byId(d, 'audit-log-append-only').status, 'fail');
    assert.match(byId(d, 'audit-log-append-only').evidence.join(' '), /disabled/);
    const weak = byId(d, 'weak-credentials');
    assert.equal(weak.status, 'fail');
    assert.match(weak.evidence.join(' '), /gate_weak use a default password/);
  } finally {
    await s.ctx.db.query(`ALTER TABLE bauta.audit_log ENABLE TRIGGER audit_log_immutable`);
    await s.ctx.db.query(`DROP TABLE public.gate_open; DROP ROLE gate_weak`);
    await s.ctx.db.query(`TRUNCATE bauta.logs`);
  }
});

test('accept=<id> turns a result into an accepted pass and keeps what was found', async () => {
  const d = await gates('?accept=database-role,backups');
  const g = byId(d, 'database-role');
  assert.equal(g.status, 'pass');
  assert.equal(g.accepted, true);
  assert.equal(g.original_status, 'fail');
  assert.equal(byId(d, 'backups').status, 'pass');
  assert.equal(byId(d, 'tls').status, 'fail');
});

test('the API login role gate passes for a role that can only become anon and authenticated', async () => {
  const su = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await su.connect();
  await su.query(
    `DROP ROLE IF EXISTS gate_api; CREATE ROLE gate_api LOGIN NOINHERIT; GRANT anon, authenticated TO gate_api`,
  );
  await su.end();
  const url = new URL(process.env.DATABASE_URL!);
  url.username = 'gate_api';
  s.ctx.db.useApiLogin(url.toString(), 2);
  s.ctx.cfg.databaseApiUrl = url.toString();
  try {
    assert.equal(byId(await gates(), 'api-login-role').status, 'pass');
    await s.ctx.db.query(`GRANT service_role TO gate_api`);
    const g = byId(await gates(), 'api-login-role');
    assert.equal(g.status, 'fail');
    assert.match(g.evidence.join(' '), /service_role/);
  } finally {
    // The pool stays (closed with the server); the gate reads the setting.
    s.ctx.cfg.databaseApiUrl = undefined;
    await s.ctx.db.query(`REVOKE service_role FROM gate_api`).catch(() => {});
  }
});

test('needs security:read; bauta gates --remote --json prints the document and exits 1 on a failure', async () => {
  const token = JSON.parse(
    (
      await s.app.inject({
        method: 'POST',
        url: '/admin/v1/tokens',
        headers: { apikey: service },
        payload: { name: 'gates-ro', scopes: ['project:read'] },
      })
    ).body,
  ).token;
  assert.equal((await s.app.inject({ url: '/admin/v1/gates', headers: { apikey: token } })).statusCode, 403);
  const sec = JSON.parse(
    (
      await s.app.inject({
        method: 'POST',
        url: '/admin/v1/tokens',
        headers: { apikey: service },
        payload: { name: 'gates-deploy', scopes: ['security:read'] },
      })
    ).body,
  ).token;
  const addr = await s.app.listen({ port: 0, host: '127.0.0.1' });
  const lines: string[] = [];
  const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
  Object.assign(process.env, { BAUTA_URL: addr, BAUTA_TOKEN: sec });
  try {
    assert.equal(await main(['gates', '--remote', '--json'], io), 1, lines.join('\n'));
    const doc = JSON.parse(lines.join('\n')) as GatesDocument;
    assert.equal(doc.schema_version, 1);
    assert.equal(doc.result, 'fail');
    lines.length = 0;
    // Accepting every failing gate leaves warnings and unknowns: exit 0, unless --strict.
    const failing = doc.gates.filter((g) => g.status === 'fail').map((g) => g.id);
    assert.equal(await main(['gates', '--remote', '--accept', failing.join(',')], io), 0, lines.join('\n'));
    assert.match(lines.join('\n'), /\(accepted\)/);
    lines.length = 0;
    const strict = await main(['gates', '--remote', '--accept', failing.join(','), '--strict'], io);
    assert.equal(strict, doc.gates.every((g) => g.status === 'pass' || g.status === 'fail') ? 0 : 1);
  } finally {
    delete process.env.BAUTA_URL;
    delete process.env.BAUTA_TOKEN;
  }
});

test('checkTls: an untrusted certificate fails, an unreachable host is unknown', async () => {
  // A throwaway self-signed certificate, made by openssl if it is installed.
  const { execFileSync } = await import('node:child_process');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const dir = await mkdtemp(path.join(tmpdir(), 'bauta-gates-tls-'));
  try {
    try {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-days',
          '2',
          '-subj',
          '/CN=localhost',
          '-keyout',
          path.join(dir, 'k.pem'),
          '-out',
          path.join(dir, 'c.pem'),
        ],
        { stdio: 'ignore' },
      );
    } catch {
      return; // no openssl here
    }
    const srv = httpsServer(
      { key: await readFile(path.join(dir, 'k.pem')), cert: await readFile(path.join(dir, 'c.pem')) },
      (_q, r) => r.end('ok'),
    );
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    try {
      const r = await checkTls(`https://localhost:${port}`);
      assert.equal(r.status, 'fail');
      assert.match(r.evidence.join(' '), /self.signed|SELF_SIGNED/i);
    } finally {
      srv.close();
    }
    const closed = await checkTls(`https://127.0.0.1:${port}`);
    assert.equal(closed.status, 'unknown');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('configuredSecrets finds secret settings and URL passwords, not public keys', () => {
  const found = configuredSecrets({
    jwtSecret: 'a-long-jwt-secret-value',
    databaseUrl: 'postgres://u:url-password-1@h/db',
    ruleFeedPublicKey: '-----BEGIN PUBLIC KEY-----\nabc',
    name: 'not-a-secret-at-all',
  });
  assert.deepEqual(found.sort(), ['a-long-jwt-secret-value', 'url-password-1']);
});
