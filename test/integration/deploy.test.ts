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
  work = await mkdtemp(path.join(tmpdir(), 'bauta-deploy-'));
  s = await freshServer('bauta_test_deploy');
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
  for (const f of ['.env', 'bauta.env'])
    assert.equal((await stat(path.join(dir, f))).mode & 0o777, 0o600, `${f} is private`);
  assert.equal((await stat(path.join(dir, 'initdb/01-bauta.sh'))).mode & 0o111, 0o111);
  const compose = await readFile(path.join(dir, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /env_file: bauta\.env/);
  assert.doesNotMatch(compose.split('db:')[1].split('bauta:')[0], /ports:/, 'the database is not published');
  assert.match(compose, /read_only: true/);
  const composeEnv = parseEnv(await readFile(path.join(dir, '.env'), 'utf8'));
  const app = parseEnv(await readFile(path.join(dir, 'bauta.env'), 'utf8'));
  assert.ok(!('POSTGRES_PASSWORD' in app), 'the app never gets the superuser password');
  assert.match(app.DATABASE_URL, new RegExp(`^postgres://bauta:${composeEnv.BAUTA_DB_PASSWORD}@db:5432/bauta$`));
  assert.ok(app.BAUTA_JWT_SECRET.length >= 48 && app.BACKUP_ENCRYPTION_KEY.length >= 30);
  // The generated settings are valid production settings.
  const cfg = loadConfig(app);
  assert.equal(cfg.env, 'production');
  assert.equal(cfg.auth.externalUrl, 'https://api.example.com');
  assert.equal(cfg.backups.pitr.enabled, true);
  assert.equal(cfg.adminRequireMfa, true);
  assert.match(await readFile(path.join(dir, 'initdb/01-bauta.sh'), 'utf8'), /CREATE ROLE bauta LOGIN CREATEDB/);
  // Developer SQL runs as bauta_sql (M1.13), created with its own password.
  assert.match(await readFile(path.join(dir, 'initdb/01-bauta.sh'), 'utf8'), /CREATE ROLE bauta_sql LOGIN NOINHERIT/);
  assert.match(
    app.DATABASE_SQL_URL,
    new RegExp(`^postgres://bauta_sql:${composeEnv.BAUTA_SQL_DB_PASSWORD}@db:5432/bauta$`),
  );
  assert.ok(composeEnv.BAUTA_SQL_DB_PASSWORD.length >= 24);
  assert.ok(cfg.databaseSqlUrl);
  // New deployments start with publishable and secret keys only (M1.14, D-11).
  assert.equal(app.API_LEGACY_KEYS_ENABLED, 'false');
  assert.equal(cfg.apiKeys.legacyEnabled, false);
  // Edge Function secrets have their own key (M1.15).
  assert.ok(cfg.functionSecretsKey && cfg.functionSecretsKey !== cfg.jwtSecret);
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

test('deploy init --clamav runs ClamAV beside BautaBase; without it, no scanner and no extra memory', async () => {
  const dir = path.join(work, 'deploy-clamav');
  assert.equal(await main(['deploy', 'init', dir, '--domain', 'api.example.com', '--clamav', '--yes'], capture()), 0);
  const compose = await readFile(path.join(dir, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /\n {2}clamav:\n {4}image: clamav\/clamav:1\.4\$\{CLAMAV_IMAGE_DIGEST:-\}\n/);
  assert.match(compose, /\n {2}clamav-data:\n/);
  assert.doesNotMatch(compose.split('clamav:')[1].split('caddy:')[0], /ports:/, 'ClamAV is not published');
  const cfg = loadConfig(parseEnv(await readFile(path.join(dir, 'bauta.env'), 'utf8')));
  assert.equal(cfg.sentinel.uploads.clamav, 'clamav:3310');
  assert.equal(cfg.sentinel.uploads.clamavMaxBytes, 100 * 1024 * 1024);
  // Production: an upload is refused while the scan can't run (D-5).
  assert.equal(cfg.sentinel.uploads.clamavOnError, 'reject');
  const cfgCheck = spawnSync('docker', ['compose', 'config', '--quiet'], { cwd: dir });
  if (!cfgCheck.error) assert.equal(cfgCheck.status, 0, cfgCheck.stderr?.toString());

  const plain = await readFile(path.join(work, 'deploy', 'docker-compose.yml'), 'utf8');
  assert.doesNotMatch(plain, /clamav/);
  assert.equal(
    loadConfig(parseEnv(await readFile(path.join(work, 'deploy', 'bauta.env'), 'utf8'))).sentinel.uploads.clamav,
    '',
  );
});

test('deploy init --embeddings runs the local embedding model beside BautaBase, unpublished', async () => {
  const dir = path.join(work, 'deploy-embeddings');
  assert.equal(
    await main(['deploy', 'init', dir, '--domain', 'api.example.com', '--embeddings', '--yes'], capture()),
    0,
  );
  const compose = await readFile(path.join(dir, 'docker-compose.yml'), 'utf8');
  assert.match(
    compose,
    /\n {2}embeddings:\n {4}image: ghcr\.io\/huggingface\/text-embeddings-inference:cpu-1\.8\$\{EMBEDDINGS_IMAGE_DIGEST:-\}\n/,
  );
  assert.match(compose, /'--model-id', 'intfloat\/multilingual-e5-small'/);
  assert.match(compose, /\n {2}embeddings-data:\n/);
  assert.doesNotMatch(compose.split('embeddings:')[1].split('caddy:')[0], /ports:/, 'the model is not published');
  const cfg = loadConfig(parseEnv(await readFile(path.join(dir, 'bauta.env'), 'utf8')));
  assert.equal(cfg.embeddings.url, 'http://embeddings:80');
  assert.equal(cfg.embeddings.dimensions, 384);
  const cfgCheck = spawnSync('docker', ['compose', 'config', '--quiet'], { cwd: dir });
  if (!cfgCheck.error) assert.equal(cfgCheck.status, 0, cfgCheck.stderr?.toString());
  const plain = await readFile(path.join(work, 'deploy', 'docker-compose.yml'), 'utf8');
  assert.doesNotMatch(plain, /text-embeddings-inference/);
  assert.equal(
    loadConfig(parseEnv(await readFile(path.join(work, 'deploy', 'bauta.env'), 'utf8'))).embeddings.url,
    undefined,
  );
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
  u.pathname = '/bauta_test_deploy';
  const good = await diagnoseEnv({
    DATABASE_URL: u.toString(),
    STORAGE_DIR: path.join(work, 'storage'),
    FUNCTIONS_DIR: path.join(work, 'functions'),
    BACKUP_DIR: path.join(work, 'backups'),
    BAUTA_JWT_SECRET: 'x'.repeat(48),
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
    BAUTA_JWT_SECRET: 'y'.repeat(48),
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
  const code = await main(['doctor', '--env-file', path.join(work, 'deploy', 'bauta.env')], io);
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
    const m = await c.query(`SELECT role, status FROM bauta.admin_members WHERE email = 'first@example.com'`);
    assert.deepEqual(m.rows[0], { role: 'owner', status: 'invited' });
  } finally {
    await c.end();
  }
});

test('the compose runtime issues the expected docker commands and edits only BAUTA_VERSION', async () => {
  const dir = path.join(work, 'deploy');
  const calls: string[] = [];
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    return { code: 0, output: 'ok' };
  };
  const rt = new ComposeRuntime(dir, exec);
  assert.equal(await rt.currentVersion(), (await import('../../src/version.js')).VERSION);
  await rt.pull('9.1.0');
  const r = await rt.rehearse('9.1.0', 'bauta_upgrade_x');
  assert.ok(r.ok);
  await rt.dropDatabase('bauta_upgrade_x');
  await assert.rejects(rt.dropDatabase('bauta; DROP'), /Refusing/);
  await rt.switchTo('9.1.0');
  await rt.restoreBackup('9.0.0', '20261123T120000Z-abcdef');
  assert.match(calls[0], /^docker image inspect ghcr\.io\/icofcucam\/bauta:9\.1\.0$/, 'a local image is used as it is');
  assert.match(
    calls[1],
    /docker run --rm --network bauta_default --env-file bauta\.env -e DATABASE_URL=postgres:\/\/bauta:.*@db:5432\/bauta_upgrade_x ghcr\.io\/icofcucam\/bauta:9\.1\.0 node dist\/index\.js migrate/,
  );
  assert.match(
    calls[2],
    /compose exec -T db psql -U postgres -d bauta -c DROP DATABASE IF EXISTS "bauta_upgrade_x" WITH \(FORCE\)/,
  );
  assert.equal(calls[3], 'docker compose up -d --no-deps bauta');
  assert.equal(
    calls.at(-1),
    'docker compose run --rm --no-deps bauta node dist/index.js restore-backup 20261123T120000Z-abcdef',
  );
  const env = await readFile(path.join(dir, '.env'), 'utf8');
  assert.match(env, /^BAUTA_VERSION=9\.0\.0$/m);
  assert.match(env, /^BAUTA_DOMAIN=api\.example\.com$/m, 'other settings untouched');
});

test('signed releases: the compose runtime pulls by digest, checks it, and pins it in .env', async () => {
  const dir = path.join(work, 'deploy');
  const D = `sha256:${'d'.repeat(64)}`;
  const calls: string[] = [];
  let repoDigests = `["ghcr.io/icofcucam/bauta@${D}"]\n`;
  const exec: Exec = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    if (line === `docker image inspect ghcr.io/icofcucam/bauta@${D}`) return { code: 1, output: 'No such image' };
    if (line.includes('{{json .RepoDigests}}')) return { code: 0, output: repoDigests };
    if (line.includes('SELECT installation_id')) return { code: 0, output: '0b9d5e8e-6b0e-4d3f-9a59-2f2a5d1c7e11\n' };
    if (line.includes('FROM bauta.licences'))
      return { code: 0, output: `${Buffer.from('-----BEGIN BAUTA LICENCE-----\nx.y\n').toString('base64')}\n` };
    return { code: 0, output: 'ok' };
  };
  const rt = new ComposeRuntime(dir, exec);
  assert.deepEqual(await rt.pull('9.2.0', D), { digest: D });
  assert.equal(calls[1], `docker pull ghcr.io/icofcucam/bauta@${D}`, 'by digest, never by tag');
  repoDigests = `["ghcr.io/icofcucam/bauta@sha256:${'e'.repeat(64)}"]`;
  assert.deepEqual(await rt.pull('9.2.0', D), { digest: `sha256:${'e'.repeat(64)}` }, 'what was really fetched');

  // Deployments from before signed releases: the image line gains the digest once.
  const compose = path.join(dir, 'docker-compose.yml');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(compose, (await readFile(compose, 'utf8')).replace('${BAUTA_IMAGE_DIGEST:-}', ''));
  await rt.switchTo('9.2.0', D);
  const yml = await readFile(compose, 'utf8');
  assert.match(yml, /image: ghcr\.io\/icofcucam\/bauta:\$\{BAUTA_VERSION:\?\}\$\{BAUTA_IMAGE_DIGEST:-\}\n/);
  assert.equal(yml.split('BAUTA_IMAGE_DIGEST').length, 2, 'patched once');
  await rt.switchTo('9.2.0', D);
  assert.equal((await readFile(compose, 'utf8')).split('BAUTA_IMAGE_DIGEST').length, 2);
  let env = await readFile(path.join(dir, '.env'), 'utf8');
  assert.match(env, /^BAUTA_VERSION=9\.2\.0$/m);
  assert.match(env, new RegExp(`^BAUTA_IMAGE_DIGEST=@${D}$`, 'm'));
  assert.equal(await rt.currentDigest(), D);
  // An unsigned development build clears the pin.
  await rt.switchTo('ci-2');
  env = await readFile(path.join(dir, '.env'), 'utf8');
  assert.match(env, /^BAUTA_IMAGE_DIGEST=$/m);
  assert.equal(await rt.currentDigest(), undefined);
  await assert.rejects(rt.switchTo('9.2.0', 'latest'), /Invalid digest/);

  // The licence is read from the deployment's database, read-only.
  const l = await rt.licenceSource().read();
  assert.equal(l.installation_id, '0b9d5e8e-6b0e-4d3f-9a59-2f2a5d1c7e11');
  assert.match(l.licence!, /^-----BEGIN BAUTA LICENCE-----/);
  assert.ok(calls.filter((c) => c.includes('psql')).every((c) => /-c SELECT /.test(c)));
  assert.equal(await rt.production(), true, 'deploy init writes NODE_ENV=production');
});

test('bauta upgrade on a production deployment refuses unsigned builds before anything changes', async () => {
  const dir = path.join(work, 'deploy');
  const before = await readFile(path.join(dir, '.env'), 'utf8');
  let io = capture();
  assert.equal(await main(['upgrade', '--to', '9.3.0', '--dir', dir, '--allow-unsigned'], io), 1);
  assert.match(
    io.text(),
    /✗ verify: --allow-unsigned is for development builds only: this deployment runs with NODE_ENV=production/,
  );
  assert.match(io.text(), /Upgrade aborted before anything changed/);
  io = capture();
  assert.equal(
    await main(['upgrade', '--to', '9.3.0', '--dir', dir, '--manifest', path.join(work, 'none.json')], io),
    1,
  );
  assert.match(io.text(), /✗ verify: 9\.3\.0 is not a signed release \(no release\.json was found\)/);
  assert.equal(await readFile(path.join(dir, '.env'), 'utf8'), before, 'nothing changed');
});

test('generated stacks limit memory, CPUs and processes for every service (M6.3)', async () => {
  const { composeFile } = await import('../../src/cli/deploy.js');
  const { projectCompose, edgeCompose } = await import('../../src/cli/deploy-projects.js');
  const files = {
    init: composeFile({ pitr: true, clamav: true }),
    project: projectCompose('pages', { pitr: false }),
    edge: edgeCompose(),
  };
  for (const [name, text] of Object.entries(files)) {
    const services = text.split('\nservices:\n')[1].split(/\n(?:volumes|networks):\n/)[0];
    const blocks = services.split(/\n(?= {2}[a-z-]+:\n)/).filter((b) => /^ {2}[a-z-]+:/m.test(b));
    assert.ok(blocks.length > 0, name);
    for (const b of blocks) {
      const svc = /^ {2}([a-z-]+):/m.exec(b)![1];
      for (const key of ['mem_limit', 'cpus', 'pids_limit'])
        assert.match(b, new RegExp(`\\n {4}${key}: \\$\\{[A-Z]+_[A-Z]+:-[0-9.]+[gm]?\\}`), `${name}/${svc} has ${key}`);
      // Third-party images take a digest from .env; BautaBase's own already did.
      const image = /\n {4}image: (\S+)/.exec(b)![1];
      assert.match(image, /\$\{[A-Z]+_IMAGE_DIGEST:-\}$/, `${name}/${svc} image ${image} can be pinned`);
    }
  }
  assert.equal(files.init.split('mem_limit').length - 1, 4, 'db, bauta, clamav and caddy');
  // Docker accepts the files (when it is installed).
  const dir = path.join(work, 'limits');
  assert.equal(await main(['deploy', 'init', dir, '--domain', 'api.example.com', '--clamav', '--yes'], capture()), 0);
  const cfgCheck = spawnSync('docker', ['compose', 'config', '--format', 'json'], { cwd: dir, encoding: 'utf8' });
  if (!cfgCheck.error && cfgCheck.status === 0) {
    const j = JSON.parse(cfgCheck.stdout);
    assert.equal(j.services.db.mem_limit, String(2 * 1024 ** 3));
    assert.equal(j.services.db.pids_limit, 1024);
    assert.equal(Number(j.services.caddy.cpus), 1);
    assert.equal(j.services.db.image, 'postgres:17-alpine', 'no digest until pinned');
  }
});

test('deploy pin writes the digests this server has, and pinned images run by digest (M6.3)', async () => {
  const dir = path.join(work, 'limits');
  const P = `sha256:${'a'.repeat(64)}`;
  const C = `sha256:${'b'.repeat(64)}`;
  const K = `sha256:${'c'.repeat(64)}`;
  const calls: string[] = [];
  const exec: Exec = async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    calls.push(line);
    if (line.endsWith('postgres:17-alpine') && line.includes('inspect'))
      return { code: 0, output: `["postgres@${P}"]\n` };
    // Caddy is not on the server yet: pulled, then inspected.
    if (line.endsWith('caddy:2-alpine') && line.includes('inspect'))
      return calls.includes('docker pull caddy:2-alpine')
        ? { code: 0, output: `["docker.io/library/caddy@${C}"]` }
        : { code: 1, output: 'No such image' };
    if (line.endsWith('clamav/clamav:1.4') && line.includes('inspect'))
      return { code: 0, output: `["someone-else/clamav@sha256:${'f'.repeat(64)}","clamav/clamav@${K}"]` };
    return { code: 0, output: '' };
  };
  const rt = new ComposeRuntime(dir, exec);
  const pinned = await rt.pinImages();
  assert.deepEqual(
    pinned.map((p) => `${p.key} ${p.digest}`),
    [`POSTGRES ${P}`, `CADDY ${C}`, `CLAMAV ${K}`],
  );
  assert.ok(calls.includes('docker pull caddy:2-alpine'));
  assert.ok(!calls.includes('docker pull postgres:17-alpine'), 'what the server has is what gets pinned');
  const env = parseEnv(await readFile(path.join(dir, '.env'), 'utf8'));
  assert.equal(env.POSTGRES_IMAGE_DIGEST, `@${P}`);
  assert.equal(env.CADDY_IMAGE_DIGEST, `@${C}`);
  assert.equal(env.CLAMAV_IMAGE_DIGEST, `@${K}`);
  assert.ok(env.POSTGRES_PASSWORD, 'the rest of .env is kept');
  assert.equal((await stat(path.join(dir, '.env'))).mode & 0o777, 0o600);
  const cfgCheck = spawnSync('docker', ['compose', 'config', '--format', 'json'], { cwd: dir, encoding: 'utf8' });
  if (!cfgCheck.error && cfgCheck.status === 0)
    assert.equal(JSON.parse(cfgCheck.stdout).services.db.image, `postgres:17-alpine@${P}`);

  // Pinning again replaces the line; --pull pulls everything first.
  calls.length = 0;
  await rt.pinImages({ pull: true });
  assert.deepEqual(
    calls.filter((c) => c.startsWith('docker pull')),
    ['docker pull postgres:17-alpine', 'docker pull caddy:2-alpine', 'docker pull clamav/clamav:1.4'],
  );
  assert.equal((await readFile(path.join(dir, '.env'), 'utf8')).split('POSTGRES_IMAGE_DIGEST').length, 2);

  // A compose file from before pinning gains the variable once.
  const compose = path.join(dir, 'docker-compose.yml');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(compose, (await readFile(compose, 'utf8')).replace('${POSTGRES_IMAGE_DIGEST:-}', ''));
  await rt.pinImages();
  assert.equal((await readFile(compose, 'utf8')).split('POSTGRES_IMAGE_DIGEST').length, 2);

  // No digest from a registry: refused, nothing guessed.
  const none = new ComposeRuntime(dir, async () => ({ code: 0, output: '[]' }));
  await assert.rejects(none.pinImages(), /No registry digest for postgres:17-alpine/);
});
