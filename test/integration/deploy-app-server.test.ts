import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile, appendFile, chmod, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { main } from '../../src/cli/index.js';
import { parseEnv } from '../../src/cli/project.js';
import type { Io } from '../../src/cli/out.js';
import { loadConfig } from '../../src/config.js';

/** `bauta deploy add-app-server`: BautaBase on a second server, behind the first server's Caddy. */
let work: string;
const capture = (): Io & { text: () => string } => {
  const lines: string[] = [];
  return {
    out: (l) => lines.push(l),
    err: (l) => lines.push(l),
    text: () => lines.join('\n').replace(/\x1b\[\d+m/g, ''),
  };
};
/** `docker compose config` when the Docker CLI is installed (no daemon needed), else null. */
const compose = (cwd: string) => {
  const r = spawnSync('docker', ['compose', 'config', '--format', 'json'], { cwd });
  if (r.error) return null;
  assert.equal(r.status, 0, `${cwd}: ${r.stderr?.toString()}`);
  const quiet = spawnSync('docker', ['compose', 'config', '--quiet'], { cwd });
  assert.equal(quiet.status, 0, `${cwd}: ${quiet.stderr?.toString()}`);
  return JSON.parse(r.stdout.toString());
};
const run = async (...args: string[]) => {
  const io = capture();
  return { code: await main(args, io), text: io.text() };
};
const S3 =
  '\nSTORAGE_BACKEND=s3\nS3_ENDPOINT=https://s3.example.com\nS3_BUCKET=files\nS3_ACCESS_KEY_ID=k\nS3_SECRET_ACCESS_KEY=s\n';
/** Caddy's braces stay balanced (no caddy binary here to validate the file). */
const balanced = (text: string) => {
  let depth = 0;
  for (const ch of text.replace(/\{\$[A-Z_]+\}/g, '')) {
    if (ch === '{') depth++;
    if (ch === '}') depth--;
    if (depth < 0) return false;
  }
  return depth === 0;
};

before(async () => {
  work = await mkdtemp(path.join(tmpdir(), 'bauta-app-server-'));
});
after(async () => {
  await rm(work, { recursive: true, force: true });
});

test('refused while files are on the local disk; then a second server behind Caddy', async () => {
  const dir = path.join(work, 'one');
  assert.equal((await run('deploy', 'init', dir, '--domain', 'api.example.com', '--pitr', '--yes')).code, 0);
  const disk = await run('deploy', 'add-app-server', '--dir', dir, '--app-ip', '10.0.0.3', '--primary-ip', '10.0.0.2');
  assert.equal(disk.code, 1);
  assert.match(disk.text, /STORAGE_DIR/);
  assert.match(disk.text, /copy-storage fs s3/);
  await appendFile(path.join(dir, 'bauta.env'), `${S3}SENTINEL_STORE=memory\n`);
  assert.equal(
    (await run('deploy', 'add-app-server', '--dir', dir, '--app-ip', '10.0.0.3')).code,
    1,
    'needs --primary-ip',
  );
  assert.equal(
    (await run('deploy', 'add-app-server', '--dir', dir, '--app-ip', 'x', '--primary-ip', '10.0.0.2')).code,
    1,
  );
  assert.equal(
    (await run('deploy', 'add-app-server', '--dir', dir, '--app-ip', '10.0.0.2', '--primary-ip', '10.0.0.2')).code,
    1,
  );
  const r = await run('deploy', 'add-app-server', '--dir', dir, '--app-ip', '10.0.0.3', '--primary-ip', '10.0.0.2');
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /caddy reload/);

  const first = parseEnv(await readFile(path.join(dir, 'bauta.env'), 'utf8'));
  const other = path.join(dir, 'app-server-10.0.0.3');
  const second = parseEnv(await readFile(path.join(other, 'bauta.env'), 'utf8'));
  assert.equal((await stat(path.join(other, 'bauta.env'))).mode & 0o777, 0o600);
  assert.equal(first.SENTINEL_STORE, 'postgres', 'limits are counted across servers');
  for (const k of ['BAUTA_JWT_SECRET', 'BACKUP_ENCRYPTION_KEY', 'S3_BUCKET', 'SENTINEL_STORE'])
    assert.equal(second[k], first[k], `${k} is the same on both servers`);
  const c1 = loadConfig(first);
  const c2 = loadConfig(second);
  assert.equal(new URL(c1.databaseUrl).host, 'db:5432');
  assert.equal(new URL(c2.databaseUrl).host, '10.0.0.2:5432', 'over the private network');
  assert.equal(new URL(second.DATABASE_API_URL).host, '10.0.0.2:5432');
  assert.equal(new URL(c2.databaseUrl).password, new URL(c1.databaseUrl).password);
  assert.equal(c1.backups.pitr.enabled, true);
  assert.equal(c2.backups.enabled, false, 'backups stay on the first server, with their files');
  assert.equal(c2.backups.pitr.enabled, false);
  assert.equal(
    parseEnv(await readFile(path.join(other, '.env'), 'utf8')).BAUTA_VERSION,
    parseEnv(await readFile(path.join(dir, '.env'), 'utf8')).BAUTA_VERSION,
  );

  const caddy = await readFile(path.join(dir, 'Caddyfile'), 'utf8');
  assert.ok(balanced(caddy), caddy);
  assert.equal(caddy.match(/reverse_proxy bauta:8000 10\.0\.0\.3:8000 \{/g)?.length, 2);
  assert.match(caddy, /lb_policy first/);
  assert.match(caddy, /lb_policy least_conn/);
  // Caddy proves itself to both servers with the secret each one's bauta.env has.
  assert.ok(first.TRUST_PROXY_SECRET && first.TRUST_PROXY_SECRET === second.TRUST_PROXY_SECRET);
  assert.equal(caddy.split(`header_up X-Bauta-Proxy-Secret "${first.TRUST_PROXY_SECRET}"`).length, 3);
  assert.match(caddy, /health_uri \/health\/live/);
  assert.match(caddy, /fail_duration 30s/);
  assert.match(caddy, /@backups path \/admin\/v1\/backups \/admin\/v1\/backups\/\*/);

  const hba = path.join(dir, 'initdb/02-app-server-10.0.0.3.sh');
  assert.equal((await stat(hba)).mode & 0o111, 0o111);
  assert.equal(spawnSync('sh', ['-n', hba]).status, 0);

  const j = compose(dir);
  if (j) {
    assert.deepEqual(
      j.services.db.ports.map((p: { host_ip: string; published: string }) => `${p.host_ip}:${p.published}`),
      ['10.0.0.2:5432'],
      'only on the private address',
    );
    assert.ok(j.services.db.volumes.some((v: { target: string }) => v.target === '/docker-entrypoint-initdb.d'));
  }
  const s = compose(other);
  if (s) {
    const b = s.services.bauta;
    assert.equal(b.image.split(':')[0], 'ghcr.io/icofcucam/bauta', 'the same image');
    assert.equal(b.read_only, true);
    assert.deepEqual(b.cap_drop, ['ALL']);
    assert.deepEqual(
      b.ports.map(
        (p: { host_ip: string; published: string; target: number }) => `${p.host_ip}:${p.published}:${p.target}`,
      ),
      ['10.0.0.3:8000:8000'],
    );
    assert.equal(Object.keys(s.services).length, 1, 'BautaBase only: no database or Caddy');
  }

  // A third server: the same Caddy block, one more upstream; the database is already published.
  const third = await run('deploy', 'add-app-server', '--dir', dir, '--app-ip', '10.0.0.4');
  assert.equal(third.code, 0, third.text);
  const caddy3 = await readFile(path.join(dir, 'Caddyfile'), 'utf8');
  assert.ok(balanced(caddy3));
  assert.equal(caddy3.match(/bauta app servers: begin/g)?.length, 1);
  assert.equal(caddy3.match(/reverse_proxy bauta:8000 10\.0\.0\.3:8000 10\.0\.0\.4:8000 \{/g)?.length, 2);
  assert.equal((await readFile(path.join(dir, 'docker-compose.yml'), 'utf8')).match(/:5432:5432/g)?.length, 1);
  const again = await run('deploy', 'add-app-server', '--dir', dir, '--app-ip', '10.0.0.4');
  assert.equal(again.code, 1);
  assert.match(again.text, /already/);
  assert.match(
    (await run('deploy', 'add-app-server', '--dir', dir, '--app-ip', '10.0.0.5', '--primary-ip', '10.0.0.9')).text,
    /already published on 10\.0\.0\.2/,
  );
});

test('the hba script lets the app server in once, and reloads', async () => {
  const data = path.join(work, 'pgdata');
  const bin = path.join(work, 'bin');
  await mkdir(data, { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(data, 'pg_hba.conf'), 'host all all all scram-sha-256\n');
  await writeFile(path.join(bin, 'psql'), `#!/bin/sh\necho "$@" >> "${path.join(work, 'psql.log')}"\n`);
  await chmod(path.join(bin, 'psql'), 0o755);
  const script = path.join(work, 'one/initdb/02-app-server-10.0.0.3.sh');
  const env = { ...process.env, PGDATA: data, PATH: `${bin}:${process.env.PATH}` };
  for (let i = 0; i < 2; i++) {
    const r = spawnSync('sh', [script], { env });
    assert.equal(r.status, 0, r.stderr.toString());
    assert.match(r.stdout.toString(), /accepts BautaBase from 10\.0\.0\.3/);
  }
  const hba = await readFile(path.join(data, 'pg_hba.conf'), 'utf8');
  assert.equal(hba.match(/^host bauta bauta,bauta_api 10\.0\.0\.3\/32 scram-sha-256$/gm)?.length, 1, 'added once');
  assert.match(await readFile(path.join(work, 'psql.log'), 'utf8'), /pg_reload_conf/);
});

test('a standby only this server reaches is refused; one on another server is kept', async () => {
  const dir = path.join(work, 'standby');
  assert.equal((await run('deploy', 'init', dir, '--domain', 'api.example.com', '--yes')).code, 0);
  await appendFile(path.join(dir, 'bauta.env'), S3);
  assert.equal((await run('deploy', 'add-standby', '--dir', dir)).code, 0);
  const local = await run('deploy', 'add-app-server', '--dir', dir, '--app-ip', '10.0.0.3', '--primary-ip', '10.0.0.2');
  assert.equal(local.code, 1);
  assert.match(local.text, /db-standby:5432/);

  const dir2 = path.join(work, 'standby2');
  assert.equal((await run('deploy', 'init', dir2, '--domain', 'api.example.com', '--yes')).code, 0);
  await appendFile(path.join(dir2, 'bauta.env'), S3);
  assert.equal(
    (await run('deploy', 'add-standby', '--dir', dir2, '--primary-ip', '10.0.0.2', '--standby-ip', '10.0.0.5')).code,
    0,
  );
  const r = await run('deploy', 'add-app-server', '--dir', dir2, '--app-ip', '10.0.0.3');
  assert.equal(r.code, 0, r.text);
  const second = loadConfig(parseEnv(await readFile(path.join(dir2, 'app-server-10.0.0.3/bauta.env'), 'utf8')));
  assert.deepEqual(second.failover.hosts, ['10.0.0.5:5432']);
  assert.equal(new URL(second.databaseUrl).host, '10.0.0.2:5432');
  const j = compose(dir2);
  if (j) assert.equal(j.services.db.ports.length, 1, 'published once, for the standby and the app server');
});

test('a project on a shared server: its site in sites/ balances over both servers', async () => {
  const dir = path.join(work, 'many');
  assert.equal((await run('deploy', 'add-project', 'app', '--domain', 'api.app.example', '--dir', dir)).code, 0);
  const pdir = path.join(dir, 'projects/app');
  await appendFile(path.join(pdir, 'bauta.env'), S3);
  assert.equal(
    (
      await run(
        'deploy',
        'add-app-server',
        '--dir',
        pdir,
        '--app-ip',
        '10.0.0.3',
        '--primary-ip',
        '10.0.0.2',
        '--port',
        '80',
      )
    ).code,
    1,
    'no privileged ports',
  );
  const r = await run(
    'deploy',
    'add-app-server',
    '--dir',
    pdir,
    '--app-ip',
    '10.0.0.3',
    '--primary-ip',
    '10.0.0.2',
    '--port',
    '8001',
  );
  assert.equal(r.code, 0, r.text);
  const site = await readFile(path.join(dir, 'sites/app.Caddyfile'), 'utf8');
  assert.ok(balanced(site));
  assert.match(site, /reverse_proxy bauta-app:8000 10\.0\.0\.3:8001 \{/);
  const s = compose(path.join(pdir, 'app-server-10.0.0.3'));
  if (s) {
    assert.equal(s.name, 'bauta-app-app');
    assert.equal(s.services.bauta.ports[0].published, '8001');
  }
  const j = compose(pdir);
  if (j) assert.equal(j.services.db.ports[0].host_ip, '10.0.0.2');
  // A Caddyfile edited by hand is left alone.
  const dir2 = path.join(work, 'edited');
  assert.equal((await run('deploy', 'init', dir2, '--domain', 'api.example.com', '--yes')).code, 0);
  await appendFile(path.join(dir2, 'bauta.env'), S3);
  const cf = path.join(dir2, 'Caddyfile');
  await writeFile(cf, (await readFile(cf, 'utf8')).replace('health_interval 5s', 'health_interval 9s'));
  const edited = await run(
    'deploy',
    'add-app-server',
    '--dir',
    dir2,
    '--app-ip',
    '10.0.0.3',
    '--primary-ip',
    '10.0.0.2',
  );
  assert.equal(edited.code, 1);
  assert.match(edited.text, /changed by hand/);
  assert.equal(
    (await run('deploy', 'add-app-server', '--dir', path.join(work, 'nowhere'), '--app-ip', '10.0.0.3')).code,
    1,
  );
});
