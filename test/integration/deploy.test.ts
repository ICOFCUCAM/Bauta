import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { main } from '../../src/cli/index.js';
import { parseEnv } from '../../src/cli/project.js';
import type { Io } from '../../src/cli/out.js';
import { loadConfig } from '../../src/config.js';
import { ComposeRuntime, type Exec } from '../../src/ops/compose-runtime.js';
import { runServerCommand } from '../../src/ops/commands.js';
import { diagnoseEnv } from '../../src/ops/diagnostics.js';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

/** Deployment (deploy init), diagnostics (check, doctor, /admin/v1/diagnostics) and the server commands. */
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
let work: string;
let s: Server;
const saved = { ...process.env };

const capture = (): Io & { text: () => string } => {
  const lines: string[] = [];
  return {
    out: (l) => lines.push(l),
    err: (l) => lines.push(l),
    text: () => lines.join('\n').replace(/\x1b\[\d+m/g, ''),
  };
};

before(async () => {
  work = await mkdtemp(path.join(tmpdir(), 'stopalava-deploy-'));
  s = await freshServer('stopalava_test_deploy');
});

after(async () => {
  await s?.close();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  await rm(work, { recursive: true, force: true });
});

test('deploy init writes a secure deployment; secrets are private and valid production settings', async () => {
  const dir = path.join(work, 'deploy');
  const io = capture();
  const code = await main(
    ['deploy', 'init', dir, '--domain', 'api.example.com', '--email', 'ops@example.com', '--pitr', '--yes'],
    io,
  );
  assert.equal(code, 0, io.text());
  for (const f of ['.env', 'stopalava.env'])
    assert.equal((await stat(path.join(dir, f))).mode & 0o777, 0o600, `${f} is private`);
  assert.equal((await stat(path.join(dir, 'initdb/01-stopalava.sh'))).mode & 0o111, 0o111);
  const compose = await readFile(path.join(dir, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /env_file: stopalava\.env/);
  assert.doesNotMatch(compose.split('db:')[1].split('stopalava:')[0], /ports:/, 'the database is not published');
  assert.match(compose, /read_only: true/);
  const composeEnv = parseEnv(await readFile(path.join(dir, '.env'), 'utf8'));
  const app = parseEnv(await readFile(path.join(dir, 'stopalava.env'), 'utf8'));
  assert.ok(!('POSTGRES_PASSWORD' in app), 'the app never gets the superuser password');
  assert.match(
    app.DATABASE_URL,
    new RegExp(`^postgres://stopalava:${composeEnv.STOPALAVA_DB_PASSWORD}@db:5432/stopalava$`),
  );
  assert.ok(app.STOPALAVA_JWT_SECRET.length >= 48 && app.BACKUP_ENCRYPTION_KEY.length >= 30);
  // The generated settings are valid production settings.
  const cfg = loadConfig(app);
  assert.equal(cfg.env, 'production');
  assert.equal(cfg.auth.externalUrl, 'https://api.example.com');
  assert.equal(cfg.backups.pitr.enabled, true);
  assert.equal(cfg.adminRequireMfa, true);
  assert.match(
    await readFile(path.join(dir, 'initdb/01-stopalava.sh'), 'utf8'),
    /CREATE ROLE stopalava LOGIN CREATEDB/,
  );
  assert.match(await readFile(path.join(dir, 'Caddyfile'), 'utf8'), /email ops@example\.com/);
  const local = path.join(work, 'local');
  assert.equal(await main(['deploy', 'init', local, '--domain', 'localhost', '--yes'], capture()), 0);
  assert.doesNotMatch(await readFile(path.join(local, 'Caddyfile'), 'utf8'), /email/, 'no empty email directive');
  // Docker Compose accepts the file (no daemon needed).
  const cfgCheck = spawnSync('docker', ['compose', 'config', '--quiet'], { cwd: dir });
  if (cfgCheck.error) test.skip?.('docker compose is not installed');
  else assert.equal(cfgCheck.status, 0, cfgCheck.stderr?.toString());

  assert.equal(
    await main(['deploy', 'init', dir, '--domain', 'api.example.com', '--yes'], capture()),
    1,
    'never overwrites secrets',
  );
  assert.equal(await main(['deploy', 'init', path.join(work, 'x'), '--domain', 'not a domain', '--yes'], capture()), 1);
});

test('diagnostics: invalid settings, an unreachable database, and a healthy setup', async () => {
  const bad = await diagnoseEnv({
    DATABASE_URL: 'postgres://u@127.0.0.1:5432/x',
    NODE_ENV: 'production',
    SITE_URL: 'nope',
  });
  assert.ok(bad.every((c) => c.area === 'config' && c.status === 'fail'));
  assert.ok(bad.length >= 2, 'every problem at once');

  const down = await diagnoseEnv({ DATABASE_URL: 'postgres://u:p@127.0.0.1:1/x', STORAGE_DIR: path.join(work, 's') });
  const db = down.find((c) => c.id === 'db-connect')!;
  assert.equal(db.status, 'fail');
  assert.match(db.fix!, /DATABASE_URL/);

  const u = new URL(ADMIN_URL);
  u.pathname = '/stopalava_test_deploy';
  const good = await diagnoseEnv({
    DATABASE_URL: u.toString(),
    STORAGE_DIR: path.join(work, 'storage'),
    FUNCTIONS_DIR: path.join(work, 'functions'),
    BACKUP_DIR: path.join(work, 'backups'),
    STOPALAVA_JWT_SECRET: 'x'.repeat(48),
    // The client tools to check, as the environment points at them (CI installs newer ones).
    ...(process.env.PG_BIN_DIR ? { PG_BIN_DIR: process.env.PG_BIN_DIR } : {}),
  });
  const fails = good.filter((c) => c.status === 'fail');
  assert.deepEqual(fails, [], JSON.stringify(fails));
  for (const id of ['db-connect', 'db-version', 'db-roles', 'migrations', 'pg-dump', 'deno', 'clock'])
    assert.ok(
      good.some((c) => c.id === id && c.status === 'ok'),
      id,
    );
  assert.ok(
    good.some((c) => c.id === 'db-superuser'),
    'reports connecting as a superuser',
  );

  // Production with plain http and no JWT secret.
  const prod = await diagnoseEnv({
    DATABASE_URL: u.toString(),
    NODE_ENV: 'production',
    STOPALAVA_JWT_SECRET: 'y'.repeat(48),
    API_EXTERNAL_URL: 'http://api.example.com',
    SITE_URL: 'https://example.com',
    STORAGE_DIR: path.join(work, 'storage'),
    FUNCTIONS_DIR: path.join(work, 'functions'),
    BACKUP_DIR: path.join(work, 'backups'),
  }).catch((e) => [{ id: 'config', status: 'fail', title: String(e) }]);
  assert.ok(
    prod.some((c) => c.id === 'https-api_external_url' && c.status === 'fail'),
    JSON.stringify(prod.map((c) => c.id)),
  );
  assert.ok(prod.some((c) => c.id === 'db-superuser' && c.status === 'warn'));
});

test('GET /admin/v1/diagnostics needs security:read; doctor --env-file checks offline', async () => {
  const service = await s.ctx.jwt.serviceKey;
  const r = await s.app.inject({ url: '/admin/v1/diagnostics', headers: { apikey: service } });
  assert.equal(r.statusCode, 200);
  const body = JSON.parse(r.body);
  assert.ok(body.checks.length > 5 && typeof body.summary.ok === 'number');
  const t = JSON.parse(
    (
      await s.app.inject({
        method: 'POST',
        url: '/admin/v1/tokens',
        headers: { apikey: service },
        payload: { name: 'ro', scopes: ['project:read'] },
      })
    ).body,
  ).token;
  assert.equal((await s.app.inject({ url: '/admin/v1/diagnostics', headers: { apikey: t } })).statusCode, 403);

  const io = capture();
  const code = await main(['doctor', '--env-file', path.join(work, 'deploy', 'stopalava.env')], io);
  assert.equal(code, 1, 'the generated deployment points at host "db", unreachable from here');
  assert.match(io.text(), /Cannot connect to the database at db:5432/);
});

test('server commands: migrate, check, invite-owner, restore-backup', async () => {
  const out: string[] = [];
  const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
  assert.equal(await runServerCommand('migrate', [], io), 0);
  assert.match(out.join('\n'), /Up to date/);
  assert.equal(await runServerCommand('invite-owner', ['first@example.com'], io), 0);
  assert.match(out.join('\n'), /#\/accept\?token=stp_inv_/);
  assert.equal(await runServerCommand('version', [], io), 0);
  assert.equal(await runServerCommand('nonsense', [], io), 2);
  assert.match(out.join('\n'), /Unknown command: nonsense/);
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    const m = await c.query(`SELECT role, status FROM stopalava.admin_members WHERE email = 'first@example.com'`);
    assert.deepEqual(m.rows[0], { role: 'owner', status: 'invited' });
  } finally {
    await c.end();
  }
});

test('the compose runtime issues the expected docker commands and edits only STOPALAVA_VERSION', async () => {
  const dir = path.join(work, 'deploy');
  const calls: string[] = [];
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    return { code: 0, output: 'ok' };
  };
  const rt = new ComposeRuntime(dir, exec);
  assert.equal(await rt.currentVersion(), (await import('../../src/version.js')).VERSION);
  await rt.pull('9.1.0');
  const r = await rt.rehearse('9.1.0', 'stopalava_upgrade_x');
  assert.ok(r.ok);
  await rt.dropDatabase('stopalava_upgrade_x');
  await assert.rejects(rt.dropDatabase('stopalava; DROP'), /Refusing/);
  await rt.switchTo('9.1.0');
  await rt.restoreBackup('9.0.0', '20261123T120000Z-abcdef');
  assert.match(
    calls[0],
    /^docker image inspect ghcr\.io\/icofcucam\/stopalava:9\.1\.0$/,
    'a local image is used as it is',
  );
  assert.match(
    calls[1],
    /docker run --rm --network stopalava_default --env-file stopalava\.env -e DATABASE_URL=postgres:\/\/stopalava:.*@db:5432\/stopalava_upgrade_x ghcr\.io\/icofcucam\/stopalava:9\.1\.0 node dist\/index\.js migrate/,
  );
  assert.match(
    calls[2],
    /compose exec -T db psql -U postgres -d stopalava -c DROP DATABASE IF EXISTS "stopalava_upgrade_x" WITH \(FORCE\)/,
  );
  assert.equal(calls[3], 'docker compose up -d --no-deps stopalava');
  assert.equal(
    calls.at(-1),
    'docker compose run --rm --no-deps stopalava node dist/index.js restore-backup 20261123T120000Z-abcdef',
  );
  const env = await readFile(path.join(dir, '.env'), 'utf8');
  assert.match(env, /^STOPALAVA_VERSION=9\.0\.0$/m);
  assert.match(env, /^STOPALAVA_DOMAIN=api\.example\.com$/m, 'other settings untouched');
});
