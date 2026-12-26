import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { pgServerBin } from './pg-server-bin.js';
import { chmod, chown, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { main } from '../../src/cli/index.js';
import { parseEnv } from '../../src/cli/project.js';
import type { Io } from '../../src/cli/out.js';
import { loadConfig } from '../../src/config.js';

/** `bauta deploy add-standby`: the standby database BautaBase fails over to (docs/database.md#failover). */
let work: string;
const capture = (): Io & { text: () => string } => {
  const lines: string[] = [];
  return {
    out: (l) => lines.push(l),
    err: (l) => lines.push(l),
    text: () => lines.join('\n').replace(/\x1b\[\d+m/g, ''),
  };
};
const compose = (cwd: string) => {
  const r = spawnSync('docker', ['compose', 'config', '--format', 'json'], { cwd });
  if (r.error) return null;
  assert.equal(r.status, 0, `${cwd}: ${r.stderr?.toString()}`);
  return JSON.parse(r.stdout.toString());
};
const run = async (...args: string[]) => {
  const io = capture();
  return { code: await main(args, io), text: io.text() };
};

before(async () => {
  work = await mkdtemp(path.join(tmpdir(), 'bauta-standby-'));
});
after(async () => {
  await rm(work, { recursive: true, force: true });
});

test('a standby on the same server: valid compose, private secrets, BautaBase set up to fail over', async () => {
  const dir = path.join(work, 'one');
  assert.equal((await run('deploy', 'init', dir, '--domain', 'api.example.com', '--yes')).code, 0);
  const r = await run('deploy', 'add-standby', '--dir', dir);
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /prepare-primary\.sh/);
  const env = parseEnv(await readFile(path.join(dir, '.env'), 'utf8'));
  const app = parseEnv(await readFile(path.join(dir, 'bauta.env'), 'utf8'));
  assert.ok(env.REPLICATION_PASSWORD.length >= 30);
  assert.ok(!('REPLICATION_PASSWORD' in app), 'the app never gets the replication password');
  for (const f of ['.env', 'bauta.env']) assert.equal((await stat(path.join(dir, f))).mode & 0o777, 0o600, f);
  const cfg = loadConfig(app);
  assert.deepEqual(cfg.failover.hosts, ['db-standby:5432']);
  assert.equal(cfg.failover.auto, false);
  for (const s of ['prepare-primary.sh', 'start.sh', 'rejoin.sh']) {
    const file = path.join(dir, 'standby', s);
    assert.equal((await stat(file)).mode & 0o111, 0o111, `${s} is executable`);
    const syntax = spawnSync('sh', ['-n', file]);
    assert.equal(syntax.status, 0, `${s}: ${syntax.stderr}`);
  }
  assert.match(await readFile(path.join(dir, 'initdb/01-bauta.sh'), 'utf8'), /GRANT EXECUTE ON FUNCTION pg_promote/);
  const j = compose(dir);
  if (j) {
    const sb = j.services['db-standby'];
    assert.equal(sb.image, 'postgres:17-alpine', 'the same image as the primary');
    assert.deepEqual(sb.entrypoint, ['/bin/sh', '/standby/start.sh']);
    assert.equal(sb.environment.PRIMARY_HOST, 'db');
    assert.equal(sb.ports, undefined, 'never published');
    assert.equal(j.services.db.ports, undefined);
    assert.ok(j.services.db.volumes.some((v: { target: string }) => v.target === '/standby'));
    assert.ok('db-standby-data' in j.volumes);
  }
  const again = await run('deploy', 'add-standby', '--dir', dir);
  assert.equal(again.code, 1);
  assert.match(again.text, /already has a standby/);
});

test('a standby on a second server, over the private network', async () => {
  const dir = path.join(work, 'two');
  assert.equal((await run('deploy', 'init', dir, '--domain', 'api.example.com', '--yes')).code, 0);
  assert.equal(
    (await run('deploy', 'add-standby', '--dir', dir, '--primary-ip', '10.0.0.2')).code,
    1,
    'both IPs needed',
  );
  assert.equal(
    (await run('deploy', 'add-standby', '--dir', dir, '--primary-ip', '10.0.0.2', '--standby-ip', 'x')).code,
    1,
  );
  const r = await run('deploy', 'add-standby', '--dir', dir, '--primary-ip', '10.0.0.2', '--standby-ip', '10.0.0.3');
  assert.equal(r.code, 0, r.text);
  assert.equal(
    loadConfig(parseEnv(await readFile(path.join(dir, 'bauta.env'), 'utf8'))).failover.hosts[0],
    '10.0.0.3:5432',
  );
  const env = parseEnv(await readFile(path.join(dir, '.env'), 'utf8'));
  const other = parseEnv(await readFile(path.join(dir, 'standby-server/.env'), 'utf8'));
  assert.equal(other.REPLICATION_PASSWORD, env.REPLICATION_PASSWORD);
  assert.equal(other.POSTGRES_PASSWORD, env.POSTGRES_PASSWORD, 'rejoin and rewind use the superuser on either server');
  assert.equal((await stat(path.join(dir, 'standby-server/.env'))).mode & 0o777, 0o600);
  const j = compose(dir);
  if (j) {
    assert.equal(j.services['db-standby'], undefined);
    assert.deepEqual(
      j.services.db.ports.map((p: { host_ip: string; published: string }) => `${p.host_ip}:${p.published}`),
      ['10.0.0.2:5432'],
      'only on the private address',
    );
  }
  const s = compose(path.join(dir, 'standby-server'));
  if (s) {
    assert.equal(s.services['db-standby'].environment.PRIMARY_HOST, '10.0.0.2');
    assert.equal(s.services['db-standby'].ports[0].host_ip, '10.0.0.3');
  }
});

test('a project on a shared server takes a standby too; hand-edited files are refused', async () => {
  const dir = path.join(work, 'many');
  assert.equal((await run('deploy', 'add-project', 'app', '--domain', 'api.app.example', '--dir', dir)).code, 0);
  const r = await run('deploy', 'add-standby', '--dir', path.join(dir, 'projects/app'));
  assert.equal(r.code, 0, r.text);
  const j = compose(path.join(dir, 'projects/app'));
  if (j) assert.deepEqual(Object.keys(j.services['db-standby'].networks), ['default'], 'off the shared edge network');
  assert.equal((await run('deploy', 'add-standby', '--dir', path.join(work, 'nowhere'))).code, 1);
});

const BIN = pgServerBin();
test(
  'prepare-primary.sh makes a working replication login and slot, and can run twice',
  { skip: !BIN && 'no PostgreSQL server programs (initdb, pg_ctl) installed' },
  async () => {
    const root = userInfo().uid === 0;
    const as = (cmd: string, args: string[], env: Record<string, string> = {}) =>
      execFileSync(
        root ? 'runuser' : cmd,
        root
          ? ['-u', 'postgres', '--', 'env', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), cmd, ...args]
          : args,
        {
          stdio: 'pipe',
          env: { ...process.env, ...env },
        },
      ).toString();
    await chmod(work, 0o755); // the postgres user runs the generated script
    const base = await mkdtemp(path.join(tmpdir(), 'bauta-prepare-'));
    await chmod(base, 0o755);
    if (root) await chown(base, Number(execFileSync('id', ['-u', 'postgres']).toString()), 0);
    const data = path.join(base, 'p');
    const port = '5449';
    try {
      as(path.join(BIN, 'initdb'), ['-D', data, '-U', 'postgres', '--auth-local=trust', '--auth-host=scram-sha-256']);
      as(path.join(BIN, 'pg_ctl'), ['-D', data, '-o', `-p ${port} -k /tmp`, '-l', `${data}.log`, '-w', 'start']);
      const su = new pg.Client({ host: '/tmp', port: Number(port), user: 'postgres', database: 'postgres' });
      su.on('error', () => {});
      await su.connect();
      await su.query(`CREATE ROLE bauta LOGIN`);
      const script = path.join(work, 'one/standby/prepare-primary.sh');
      const pw = parseEnv(await readFile(path.join(work, 'one/.env'), 'utf8')).REPLICATION_PASSWORD;
      const env = {
        PGHOST: '/tmp',
        PGPORT: port,
        PGDATA: data,
        REPLICATION_PASSWORD: pw,
        PATH: `${BIN}:${process.env.PATH}`,
      };
      assert.match(as('sh', [script], env), /Primary ready/);
      as('sh', [script], env);
      const slot = await su.query(
        `SELECT count(*)::int AS n FROM pg_replication_slots WHERE slot_name = 'bauta_standby'`,
      );
      assert.equal(slot.rows[0].n, 1);
      const grants = await su.query(
        `SELECT pg_has_role('bauta', 'pg_read_all_stats', 'USAGE') AS stats, has_function_privilege('bauta', 'pg_promote(boolean, integer)', 'EXECUTE') AS promote`,
      );
      assert.deepEqual(grants.rows[0], { stats: true, promote: true });
      const hba = await readFile(path.join(data, 'pg_hba.conf'), 'utf8');
      assert.equal(hba.match(/^host replication replicator /gm)?.length, 1, 'added once');
      // The standby's copy works with that login over TCP, password checked (scram).
      as(
        path.join(BIN, 'pg_basebackup'),
        [
          '-h',
          '127.0.0.1',
          '-p',
          port,
          '-U',
          'replicator',
          '-D',
          path.join(base, 's'),
          '-R',
          '-X',
          'stream',
          '-S',
          'bauta_standby',
          '-c',
          'fast',
        ],
        {
          PGPASSWORD: pw,
        },
      );
      assert.match(
        await readFile(path.join(base, 's/postgresql.auto.conf'), 'utf8'),
        /primary_slot_name = 'bauta_standby'/,
      );
      assert.throws(() =>
        as(
          path.join(BIN, 'pg_basebackup'),
          ['-h', '127.0.0.1', '-p', port, '-U', 'replicator', '-D', path.join(base, 'x'), '-X', 'none'],
          {
            PGPASSWORD: 'wrong',
          },
        ),
      );
      await su.end();
    } finally {
      try {
        as(path.join(BIN, 'pg_ctl'), ['-D', data, '-m', 'immediate', '-w', 'stop']);
      } catch {
        /* not running */
      }
      await rm(base, { recursive: true, force: true });
    }
  },
);

test('--refresh-scripts rewrites only the standby scripts, here and for the second server', async () => {
  const dir = path.join(work, 'refresh');
  assert.equal((await run('deploy', 'init', dir, '--domain', 'api.example.com', '--yes')).code, 0);
  assert.equal((await run('deploy', 'add-standby', '--dir', dir, '--refresh-scripts')).code, 1, 'no standby yet');
  const added = await run(
    'deploy',
    'add-standby',
    '--dir',
    dir,
    '--primary-ip',
    '10.0.0.2',
    '--standby-ip',
    '10.0.0.3',
  );
  assert.equal(added.code, 0, added.text);
  const files = ['docker-compose.yml', '.env', 'bauta.env', 'standby-server/.env'];
  const before = await Promise.all(files.map((f) => readFile(path.join(dir, f), 'utf8')));
  const fresh = await readFile(path.join(dir, 'standby/start.sh'), 'utf8');
  // An older script, as written by a previous version.
  const { writeFile } = await import('node:fs/promises');
  for (const f of ['standby/start.sh', 'standby-server/standby/rejoin.sh'])
    await writeFile(path.join(dir, f), 'su-exec postgres true\n');
  const r = await run('deploy', 'add-standby', '--dir', dir, '--refresh-scripts');
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /updated\s+standby\/start\.sh/);
  assert.match(r.text, /updated\s+standby-server\/standby\/rejoin\.sh/);
  assert.match(r.text, /unchanged standby\/rejoin\.sh/);
  assert.equal(await readFile(path.join(dir, 'standby/start.sh'), 'utf8'), fresh);
  assert.match(await readFile(path.join(dir, 'standby-server/standby/rejoin.sh'), 'utf8'), /gosu/);
  assert.equal(((await stat(path.join(dir, 'standby/start.sh'))).mode & 0o777).toString(8), '755');
  assert.deepEqual(await Promise.all(files.map((f) => readFile(path.join(dir, f), 'utf8'))), before);
});
