import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import net from 'node:net';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { loadConfig } from '../../src/config.js';
import { presentedChain } from '../../src/db/tls.js';
import { freshServer } from './helpers.js';

/**
 * Project settings → Database (gap batch 9): rotating the password BautaBase connects with (kept in
 * DATABASE_PASSWORD_FILE), Require TLS, and the certificate the database presents.
 */
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
const ROLE = 'bauta_rotation_test';
const DB = 'bauta_test_database_settings';
const dir = mkdtempSync(path.join(tmpdir(), 'bauta-dbpw-'));
const passwordFile = path.join(dir, 'db-password');
let s: Server;
let service: string;

const admin = async (sql: string) => {
  const c = new pg.Client({ connectionString: ADMIN_URL });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
};

before(async () => {
  await admin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin(`DROP ROLE IF EXISTS ${ROLE}`);
  await admin(`CREATE ROLE ${ROLE} LOGIN SUPERUSER PASSWORD 'first-password-0123456789'`);
  const url = new URL(ADMIN_URL);
  url.username = ROLE;
  url.password = 'first-password-0123456789';
  url.pathname = `/${DB}`;
  s = await freshServer(DB, { DATABASE_URL: url.toString(), DATABASE_PASSWORD_FILE: passwordFile });
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
  await admin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin(`DROP ROLE IF EXISTS ${ROLE}`);
  rmSync(dir, { recursive: true, force: true });
});

const call = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) =>
  s.app.inject({ method, url, remoteAddress: '127.0.0.1', headers: { apikey: service }, payload });

test('rotating the database password: confirmed, verified, kept in the password file', async () => {
  assert.equal((await call('POST', '/admin/v1/database/password', {})).statusCode, 400);
  assert.equal(
    (await call('POST', '/admin/v1/database/password', { confirm: 'rotate', password: 'short' })).statusCode,
    400,
  );
  const r = await call('POST', '/admin/v1/database/password', { confirm: 'rotate' });
  assert.equal(r.statusCode, 200, r.body);
  const { role, password, restart_recommended } = r.json();
  assert.equal(role, ROLE);
  assert.match(password, /^[\w-]{30,}$/);
  assert.equal(restart_recommended, true);
  assert.equal(readFileSync(passwordFile, 'utf8').trim(), password);
  assert.equal(statSync(passwordFile).mode & 0o777, 0o600);
  assert.equal(decodeURIComponent(new URL(s.ctx.cfg.databaseUrl).password), password);
  // New connections use it, and the role has a SCRAM verifier (never the clear text).
  const fresh = await s.ctx.db.pool.connect();
  fresh.release();
  const stored = await s.ctx.db.query(`SELECT rolpassword FROM pg_authid WHERE rolname = $1`, [ROLE]);
  assert.match(stored.rows[0].rolpassword, /^SCRAM-SHA-256\$4096:/);
  assert.equal(
    (await s.ctx.db.query(`SELECT 1 FROM bauta.audit_log WHERE action = 'database.password.rotate'`)).rowCount,
    1,
  );
  assert.ok(!JSON.stringify((await s.ctx.db.query(`SELECT detail FROM bauta.audit_log`)).rows).includes(password));
  // At the next start the file's password replaces the one in DATABASE_URL.
  assert.equal(decodeURIComponent(new URL(loadConfig().databaseUrl).password), password);
});

test('without DATABASE_PASSWORD_FILE a rotation is refused (it would be lost at restart)', async () => {
  const file = s.ctx.cfg.databasePasswordFile;
  s.ctx.cfg.databasePasswordFile = undefined;
  try {
    const r = await call('POST', '/admin/v1/database/password', { confirm: 'rotate' });
    assert.equal(r.statusCode, 409);
    assert.equal(r.json().code, 'password_file_unset');
  } finally {
    s.ctx.cfg.databasePasswordFile = file;
  }
});

test('Require TLS can only be turned on over an encrypted connection; the certificate needs TLS', async () => {
  const r = await call('PATCH', '/admin/v1/settings', { values: { DATABASE_REQUIRE_TLS: true } });
  assert.equal(r.statusCode, 422, r.body);
  assert.equal(r.json().code, 'would_break_startup');
  const section = (await call('GET', '/admin/v1/settings?section=database')).json();
  assert.equal(section.sections[0].settings[0].key, 'DATABASE_REQUIRE_TLS');
  const cert = await call('GET', '/admin/v1/database/tls/certificate');
  assert.equal(cert.statusCode, 409, cert.body);
  assert.equal(cert.json().code, 'tls_off');
});

test('the presented chain is read with an SSLRequest and returned as PEM', async (t) => {
  const key = path.join(dir, 'key.pem');
  const crt = path.join(dir, 'crt.pem');
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        key,
        '-out',
        crt,
        '-days',
        '2',
        '-subj',
        '/CN=db.test',
      ],
      { stdio: 'ignore' },
    );
  } catch {
    t.skip('openssl is not installed');
    return;
  }
  const context = tls.createSecureContext({ key: readFileSync(key), cert: readFileSync(crt) });
  // A stand-in for PostgreSQL: answer the SSLRequest with S, then speak TLS.
  const server = net.createServer((sock) => {
    sock.once('data', () => {
      sock.write('S');
      const secure = new tls.TLSSocket(sock, { isServer: true, secureContext: context });
      secure.on('error', () => {});
    });
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  try {
    const port = (server.address() as net.AddressInfo).port;
    const chain = await presentedChain('127.0.0.1', port);
    assert.ok(chain);
    assert.equal(chain.certificates.length, 1);
    assert.match(chain.certificates[0].subject, /CN=db\.test/);
    assert.equal(chain.certificates[0].self_signed, true);
    assert.equal(chain.pem.replace(/\s/g, ''), readFileSync(crt, 'utf8').replace(/\s/g, ''));
  } finally {
    server.close();
  }
  writeFileSync(key, '');
});
