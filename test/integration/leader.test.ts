import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { loadConfig } from '../../src/config.js';
import { Leader, LEADER_LOCK } from '../../src/coordination.js';
import { createServer, type Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

/**
 * Several BautaBase servers on one database (`bauta deploy add-app-server`): one of them, elected
 * through an advisory lock, runs the jobs that must run once; another takes over when it stops.
 */
const DB = 'bauta_test_leader';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let a: Server;
let b: Server | undefined;

async function until(what: string, fn: () => Promise<boolean> | boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}
const auditRuns = async (s: Server) =>
  Number((await s.ctx.db.query(`SELECT count(*)::int AS n FROM sentinel.audit_runs`)).rows[0].n);

before(async () => {
  a = await freshServer(DB);
  // A second server on the same database, as behind Caddy's load balancer.
  b = await createServer(loadConfig(), { logger: false });
});
after(async () => {
  await b?.close();
  await a?.close();
});

test('exactly one of two servers leads, and only it records the scheduled posture audit', async () => {
  assert.equal(a.leader.isLeader, true, 'the first server took the lock');
  assert.equal(b!.leader.isLeader, false);
  assert.ok(a.leader.since);
  assert.equal(b!.leader.since, null);
  // Both audited at start-up; only the leader recorded it in the history.
  await until('the leader records its audit', async () => (await auditRuns(a)) >= 1);
  await until('the other server audits too', () => b!.ctx.auditor.lastFindings.length > 0);
  await sleep(300);
  assert.equal(await auditRuns(a), 1);
  // Trying again changes nothing while the leader runs.
  assert.equal(await b!.leader.tryLead(), false);
  const holders = await a.ctx.db.query(
    `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted
        AND ((classid::bigint << 32) | objid::bigint) = $1 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    [LEADER_LOCK],
  );
  assert.equal(holders.rows[0].n, 1, 'one session holds the leader lock');
});

test('when the leader stops, another server takes over', async () => {
  await a.leader.stop();
  assert.equal(a.leader.isLeader, false);
  assert.equal(await b!.leader.tryLead(), true);
  assert.equal(b!.leader.isLeader, true);
  // The stopped one never leads again; a new one doesn't while b leads.
  assert.equal(await a.leader.tryLead(), false);
  const c = new Leader(
    () => a.ctx.cfg.databaseUrl,
    () => {},
  );
  assert.equal(await c.tryLead(), false);
  await c.stop();
});

test('a leader that loses its database connection gives the lock up', async () => {
  const msgs: string[] = [];
  const admin = new pg.Client({ connectionString: a.ctx.cfg.databaseUrl });
  await admin.connect();
  try {
    assert.equal(b!.leader.isLeader, true);
    const c = new Leader(
      () => a.ctx.cfg.databaseUrl,
      (m) => msgs.push(m),
    );
    assert.equal(await c.tryLead(), false);
    // The leader's own session ends (a database restart, a network cut).
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'bauta-leader' AND datname = current_database()`,
    );
    await until('b notices', () => !b!.leader.isLeader);
    await until('c takes over', () => c.tryLead());
    assert.ok(msgs.some((m) => /this server runs the once-only jobs/.test(m)));
    await c.stop();
  } finally {
    await admin.end();
  }
});
