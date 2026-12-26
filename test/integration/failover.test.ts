import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, chown, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { loadConfig } from '../../src/config.js';
import { choosePrimary, Failover, FailoverError, type NodeState } from '../../src/db/failover.js';
import { createServer, type Server } from '../../src/server.js';
import { pgServerBin } from './pg-server-bin.js';

/**
 * Database failover with real streaming replication: the test makes its own primary and standbys
 * (they get promoted and fenced, so never the shared test database). Needs PostgreSQL's server programs.
 */
const BIN = pgServerBin();
const skip = !BIN && 'no PostgreSQL server programs (initdb, pg_ctl) installed';
const P = 5446;
const S = 5447;
const S2 = 5448;
let work: string;
const servers: Server[] = [];
const root = userInfo().uid === 0;

const sh = (cmd: string, args: string[]) =>
  execFileSync(
    root ? 'runuser' : path.join(BIN, cmd),
    root ? ['-u', 'postgres', '--', path.join(BIN, cmd), ...args] : args,
    {
      stdio: 'pipe',
    },
  ).toString();
const dir = (port: number) => path.join(work, String(port));
const start = (port: number) =>
  sh('pg_ctl', ['-D', dir(port), '-o', `-p ${port} -k /tmp`, '-l', `${dir(port)}.log`, '-w', 'start']);
const stop = (port: number, mode = 'fast') => {
  try {
    sh('pg_ctl', ['-D', dir(port), '-m', mode, '-w', 'stop']);
  } catch {
    /* not running */
  }
};
const url = (port: number, db = 'bauta_fo') => `postgres://postgres@127.0.0.1:${port}/${db}`;
const standbyOf = (from: number, port: number) => {
  sh('pg_basebackup', [
    '-h',
    '127.0.0.1',
    '-p',
    String(from),
    '-U',
    'postgres',
    '-D',
    dir(port),
    '-R',
    '-X',
    'stream',
    '-c',
    'fast',
  ]);
  start(port);
};
const sql = async (port: number, text: string, params: unknown[] = []) => {
  const c = new pg.Client({ connectionString: url(port) });
  await c.connect();
  try {
    return (await c.query(text, params)).rows;
  } finally {
    await c.end();
  }
};
const waitFor = async (what: string, fn: () => Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.fail(`timed out waiting for ${what}`);
};

const serverFor = async (primary: number, standbys: number[], extra: Record<string, string> = {}) => {
  const env = {
    ...process.env,
    DATABASE_URL: url(primary),
    DATABASE_FAILOVER_HOSTS: standbys.map((p) => `127.0.0.1:${p}`).join(','),
    DATABASE_FAILOVER_INTERVAL: '1',
    DATABASE_FAILOVER_STATE_FILE: path.join(work, 'state.json'),
    BAUTA_JWT_SECRET: 'test-secret-Kq8#vN2$pL5@wR9!zX3&mT6^bY1*cF4-hJ7',
    STORAGE_DIR: path.join(work, 'storage'),
    BACKUP_DIR: path.join(work, 'backups'),
    BACKUP_SCHEDULE: 'off',
    SENTINEL_AUDIT_INTERVAL: '3600',
    MAIL_TRANSPORT: 'memory',
    ...extra,
  };
  const s = await createServer(loadConfig(env), { logger: false });
  servers.push(s);
  return s;
};
const call = async (s: Server, method: string, url: string, body?: unknown) => {
  const r = await s.app.inject({
    method: method as 'GET',
    url,
    headers: { apikey: await s.ctx.jwt.serviceKey, authorization: `Bearer ${await s.ctx.jwt.serviceKey}` },
    ...(body !== undefined && { payload: body as object }),
  });
  return { status: r.statusCode, json: r.json() };
};
const closeAll = async () => {
  for (const s of servers.splice(0)) await s.close().catch(() => {});
};

before(async () => {
  if (skip) return;
  work = await mkdtemp(path.join(tmpdir(), 'bauta-failover-'));
  await chmod(work, 0o755);
  if (root) await chown(work, Number(execFileSync('id', ['-u', 'postgres']).toString()), 0);
  for (const p of [P, S, S2]) stop(p, 'immediate');
  sh('initdb', ['-D', dir(P), '-U', 'postgres', '--auth=trust', '-c', 'wal_keep_size=64MB']);
  start(P);
  const c = new pg.Client({ connectionString: url(P, 'postgres') });
  await c.connect();
  await c.query('CREATE DATABASE bauta_fo');
  await c.end();
  standbyOf(P, S);
});

after(async () => {
  if (skip) return;
  await closeAll();
  for (const p of [P, S, S2]) stop(p, 'immediate');
  await rm(work, { recursive: true, force: true });
});

test('choosing the primary: the newest timeline wins; diverged and older primaries are refused', () => {
  const n = (host: string, role: 'primary' | 'standby', timeline: number, systemId = '1'): NodeState => ({
    host,
    reachable: true,
    role,
    timeline,
    systemId,
    checkedAt: '',
  });
  assert.equal(choosePrimary([n('a:1', 'primary', 1), n('b:1', 'primary', 2)]).primary?.host, 'b:1');
  assert.deepEqual(
    choosePrimary([n('a:1', 'primary', 1), n('b:1', 'primary', 2)]).stale.map((x) => x.host),
    ['a:1'],
  );
  assert.equal(choosePrimary([n('a:1', 'primary', 3), n('b:1', 'standby', 3)]).primary?.host, 'a:1');
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return (e as FailoverError).code;
    }
  };
  assert.equal(
    code(() => choosePrimary([n('a:1', 'primary', 2), n('b:1', 'primary', 2)])),
    'two_primaries',
  );
  assert.equal(
    code(() => choosePrimary([n('a:1', 'primary', 1), n('b:1', 'standby', 1, '2')])),
    'different_clusters',
  );
  assert.equal(
    code(() => choosePrimary([n('a:1', 'primary', 1)], { systemId: '1', timeline: 2, host: 'b:1', at: '' })),
    'older_primary',
  );
  assert.equal(choosePrimary([{ host: 'a:1', reachable: false, checkedAt: '' }]).primary, null);
});

test('automatic failover never promotes a standby that still hears the primary', () => {
  const cfg = loadConfig({
    DATABASE_URL: 'postgres://u@db:5432/x',
    DATABASE_FAILOVER_HOSTS: 'standby:5432,far:5432',
    DATABASE_FAILOVER_AUTO: 'true',
  });
  const f = new Failover({ cfg } as never);
  const base = {
    reachable: true,
    role: 'standby' as const,
    systemId: '1',
    timeline: 1,
    canPromote: true,
    canSeeReceiver: true,
    checkedAt: '',
  };
  const [a, b] = f.candidates([
    { host: 'db:5432', reachable: false, error: 'timeout', checkedAt: '' },
    { ...base, host: 'standby:5432', receiver: 'streaming', receiverAgeSeconds: 1, lagBytes: 0 },
    { ...base, host: 'far:5432', receiver: null, lagBytes: 999_999_999 },
  ]);
  assert.match(a.reason!, /still receives from the primary/);
  assert.match(b.reason!, /bytes behind/);
  const [ok] = f.candidates([
    { host: 'db:5432', reachable: false, checkedAt: '' },
    { ...base, host: 'standby:5432', receiver: 'waiting', lagBytes: 100 },
  ]);
  assert.equal(ok.reason, null);
  const [hidden] = f.candidates([
    { host: 'db:5432', reachable: false, checkedAt: '' },
    { ...base, host: 'standby:5432', canSeeReceiver: false, receiver: null, lagBytes: 0 },
  ]);
  assert.match(hidden.reason!, /pg_read_all_stats/);
});

test(
  'planned switchover: nothing lost, the old primary is read-only, every restart finds the new one',
  { skip },
  async () => {
    const s = await serverFor(P, [S]);
    await s.ctx.db.query(`CREATE TABLE notes (id int PRIMARY KEY, body text)`);
    await s.ctx.db.query(`INSERT INTO notes VALUES (1, 'before')`);
    let st = await call(s, 'GET', '/admin/v1/database/failover');
    assert.equal(st.status, 200);
    assert.equal(st.json.primary, `127.0.0.1:${P}`);
    const standby = st.json.servers.find((x: { host: string }) => x.host === `127.0.0.1:${S}`);
    assert.equal(standby.state, 'standby');
    assert.equal(typeof standby.lag_bytes, 'number');

    // Refused: the wrong confirmation, a promotion while the primary is up, an unknown server.
    const target = `127.0.0.1:${S}`;
    assert.equal(
      (await call(s, 'POST', '/admin/v1/database/failover', { target, mode: 'switchover', confirm: 'x' })).status,
      400,
    );
    const up = await call(s, 'POST', '/admin/v1/database/failover', { target, mode: 'promote', confirm: target });
    assert.equal(up.status, 409);
    assert.equal(up.json.code, 'primary_up');
    const unknown = await call(s, 'POST', '/admin/v1/database/failover', {
      target: 'x:1',
      mode: 'switchover',
      confirm: 'x:1',
    });
    assert.equal(unknown.json.code, 'unknown_server');

    await s.ctx.db.query(`INSERT INTO notes SELECT g, 'bulk' FROM generate_series(2, 2000) g`);
    st = await call(s, 'POST', '/admin/v1/database/failover', { target, mode: 'switchover', confirm: target });
    assert.equal(st.status, 200, JSON.stringify(st.json));
    assert.equal(st.json.primary, target);
    assert.equal(st.json.events[0].kind, 'switchover');
    // BautaBase now writes to the former standby, which has every row.
    await s.ctx.db.query(`INSERT INTO notes VALUES (5000, 'after')`);
    assert.equal((await sql(S, `SELECT count(*)::int AS n FROM notes`))[0].n, 2001);
    assert.equal((await sql(S, `SHOW default_transaction_read_only`))[0].default_transaction_read_only, 'off');
    // The old primary refuses writes.
    assert.equal((await sql(P, `SHOW default_transaction_read_only`))[0].default_transaction_read_only, 'on');
    await assert.rejects(sql(P, `INSERT INTO notes VALUES (9, 'lost')`), /read-only/);
    const old = st.json.servers.find((x: { host: string }) => x.host === `127.0.0.1:${P}`);
    assert.equal(old.state, 'old_primary');
    const health = await call(s, 'GET', '/admin/v1/health');
    if (health.status === 200)
      assert.equal(
        health.json.checks.find((c: { id: string }) => c.id === 'failover')?.status,
        'fail',
        'no standby left',
      );
    await closeAll();

    // A restart with the old DATABASE_URL goes to the new primary (newer timeline).
    const again = await serverFor(P, [S]);
    assert.equal((await call(again, 'GET', '/admin/v1/database/failover')).json.primary, target);
    assert.equal((await again.ctx.db.query(`SELECT body FROM notes WHERE id = 5000`)).rows[0].body, 'after');
    await closeAll();

    // With the new primary down, the old one is never used again: its writes would be lost.
    stop(S);
    await assert.rejects(serverFor(P, [S]), /older one/);
    start(S);
  },
);

test(
  'automatic failover: the primary and its standby both lose contact, the standby is promoted',
  { skip },
  async () => {
    // S is now the primary; S2 its standby.
    standbyOf(S, S2);
    const s = await serverFor(S, [S2], { DATABASE_FAILOVER_AUTO: 'true', DATABASE_FAILOVER_AFTER: '10' });
    await waitFor('S2 streaming', async () => {
      const st = await call(s, 'GET', '/admin/v1/database/failover');
      return st.json.servers.find((x: { host: string }) => x.host === `127.0.0.1:${S2}`)?.state === 'standby';
    });
    await s.ctx.db.query(`INSERT INTO notes VALUES (6000, 'replicated')`);
    await waitFor('row on S2', async () => (await sql(S2, `SELECT 1 FROM notes WHERE id = 6000`)).length === 1);
    await waitFor('lag known', async () => {
      const st = await call(s, 'GET', '/admin/v1/database/failover');
      return st.json.servers.find((x: { host: string }) => x.host === `127.0.0.1:${S2}`)?.lag_bytes !== null;
    });
    stop(S, 'immediate');
    await waitFor(
      'automatic promotion',
      async () => (await call(s, 'GET', '/admin/v1/database/failover')).json.primary === `127.0.0.1:${S2}`,
      40_000,
    );
    // The promotion is recorded as an event just after the primary changes.
    await waitFor(
      'the automatic failover event',
      async () => (await call(s, 'GET', '/admin/v1/database/failover')).json.events[0]?.kind === 'automatic',
    );
    const st = await call(s, 'GET', '/admin/v1/database/failover');
    assert.equal(st.json.events[0].kind, 'automatic');
    assert.ok(st.json.events[0].detail.down_seconds >= 10);
    await s.ctx.db.query(`INSERT INTO notes VALUES (7000, 'on S2')`);
    assert.equal((await sql(S2, `SELECT body FROM notes WHERE id = 6000`))[0].body, 'replicated');
    // REST works through the new primary.
    const r = await s.app.inject({
      method: 'GET',
      url: '/rest/v1/notes?id=eq.7000',
      headers: { apikey: await s.ctx.jwt.serviceKey },
    });
    assert.equal(r.statusCode, 200);
    await closeAll();
    await writeFile(path.join(work, 'done'), '');
  },
);
