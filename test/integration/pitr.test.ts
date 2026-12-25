import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { connectWhenReady, pgRecoveryTime } from '../../src/backup/pitr.js';
import { startFakeS3 } from './fake-s3.js';
import { freshServer, newIp } from './helpers.js';

/**
 * Point-in-time recovery against a real PostgreSQL: WAL streaming through a replication slot,
 * encrypted WAL archive, base backups, recovery to a time and to a named restore point,
 * the recovery drill, retention and the API.
 *
 * Starting a recovered PostgreSQL needs server binaries of the same version and a non-root user;
 * where those are missing, the tests check the prepared directory and say so.
 */
const DB = 'bauta_test_pitr';
const DIR = `/tmp/bauta-test-backups-${DB}`;
const SLOT = 'bauta_test_pitr';
const KEY = 'pitr test passphrase, long enough';
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
let s: Server;
let service: string;

async function admin(sql: string, params: unknown[] = []) {
  const c = new pg.Client({ connectionString: ADMIN_URL });
  await c.connect();
  try {
    return await c.query(sql, params);
  } finally {
    await c.end();
  }
}

async function until(what: string, fn: () => Promise<boolean>, ms = 30_000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

const api = (method: string, url: string, payload?: object, key = service) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: { apikey: key }, remoteAddress: newIp() });

/** Where a recovered directory can be started: same-version pg_ctl, not root. */
function serverBinaries(): string | null {
  if (process.getuid?.() === 0) return null;
  const version = spawnSync('psql', ['--no-psqlrc', '-tAc', 'SHOW server_version_num', ADMIN_URL]).stdout?.toString();
  const major = Math.floor(Number(version) / 10000);
  const pgCtl = `/usr/lib/postgresql/${major}/bin/pg_ctl`;
  return existsSync(pgCtl) ? pgCtl : null;
}
const PG_CTL = serverBinaries();

/** Start PostgreSQL on a recovered directory, run `fn` against it, stop it. */
async function withRecovered<T>(dir: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const sock = await mkdtemp(path.join(os.tmpdir(), 'stp-'));
  await writeFile(path.join(dir, 'pg_hba.conf'), 'local all all trust\n');
  const port = 55_000 + Math.floor(Math.random() * 5000);
  const opts = `-p ${port} -c listen_addresses='' -c unix_socket_directories='${sock}' -c archive_mode=off -c hot_standby=off`;
  const start = spawnSync(PG_CTL!, ['-D', dir, '-l', `${dir}.log`, '-w', '-t', '120', '-o', opts, 'start']);
  assert.equal(
    start.status,
    0,
    `${start.stderr}${existsSync(`${dir}.log`) ? await readFile(`${dir}.log`, 'utf8') : ''}`,
  );
  const c = await connectWhenReady({ host: sock, port, user: 'postgres', database: DB });
  try {
    await until('promotion', async () => !(await c.query('SELECT pg_is_in_recovery() AS r')).rows[0].r);
    return await fn(c);
  } finally {
    await c.end().catch(() => {});
    spawnSync(PG_CTL!, ['-D', dir, '-m', 'immediate', 'stop']);
    await rm(sock, { recursive: true, force: true });
  }
}

before(async () => {
  await rm(DIR, { recursive: true, force: true });
  await admin(
    `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = $1 AND NOT active`,
    [SLOT],
  );
  s = await freshServer(DB, {
    PITR_ENABLED: 'true',
    PITR_SLOT: SLOT,
    PITR_BASE_SCHEDULE: '@yearly',
    // Drills run when a test asks; the scheduled drill test turns the schedule on itself.
    PITR_DRILL_SCHEDULE: 'off',
    BACKUP_ENCRYPTION_KEY: KEY,
  });
  service = await s.ctx.jwt.serviceKey;
  await until('WAL streaming', async () => {
    await s.pitr.tick();
    return (await s.pitr.slot()).active;
  });
  await s.ctx.db.query(`CREATE TABLE public.ledger (id serial PRIMARY KEY, note text NOT NULL)`);
});

after(async () => {
  await s?.close();
  for (const k of ['PITR_ENABLED', 'PITR_SLOT', 'PITR_BASE_SCHEDULE', 'PITR_DRILL_SCHEDULE', 'BACKUP_ENCRYPTION_KEY'])
    delete process.env[k];
  await until(
    'the WAL receiver to stop',
    async () => !(await s.pitr.slot().catch(() => ({ active: false }))).active,
    10_000,
  ).catch(() => {});
  await admin(`SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = $1`, [
    SLOT,
  ]).catch(() => {});
  await admin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await rm(DIR, { recursive: true, force: true });
  for (const n of await readdir('/tmp')) {
    if (n.startsWith(`bauta-test-backups-${DB}-`)) await rm(path.join('/tmp', n), { recursive: true, force: true });
  }
});

test('WAL streams through the replication slot into an encrypted archive', async () => {
  await s.ctx.db.query(`INSERT INTO public.ledger (note) SELECT 'early ' || g FROM generate_series(1, 50) g`);
  await admin('SELECT pg_switch_wal()');
  await s.ctx.db.query(`INSERT INTO public.ledger (note) VALUES ('after switch')`);
  await until('an archived segment', async () => {
    await s.pitr.tick();
    return (await readdir(path.join(DIR, 'pitr/wal'))).some((f) => /^[0-9A-F]{24}\.gz\.enc$/.test(f));
  });
  // A segment still being written (.tmp, renamed when complete) may be there too.
  const files = (await readdir(path.join(DIR, 'pitr/wal'))).filter((f) => !f.endsWith('.tmp'));
  assert.ok(
    files.every((f) => f.endsWith('.gz.enc')),
    `every archived file is encrypted: ${files}`,
  );
  const raw = await readFile(
    path.join(
      DIR,
      'pitr/wal',
      files.find((f) => f.endsWith('.gz.enc'))!,
    ),
  );
  assert.equal(raw.subarray(0, 6).toString(), 'STPBK1');
  const state = await s.pitr.streamState();
  assert.ok(state?.running && state.leader && state.last_wal_at, JSON.stringify(state));
  assert.ok(!JSON.stringify(await readdir(path.join(DIR, 'pitr'))).includes(KEY));
});

test('a base backup is taken from the WAL stream, encrypted and checksummed', async () => {
  // The first base backup starts by itself once WAL streams (in the background, so the WAL test
  // above kept archiving meanwhile); a second one is refused until it finishes.
  await until(
    'the automatic first base backup',
    async () => {
      await s.pitr.tick();
      const all = await s.pitr.bases();
      return all.length > 0 && all.every((b) => b.state !== 'running');
    },
    600_000,
  );
  const b = await s.pitr.createBase('manual');
  assert.equal(b.state, 'completed', b.error);
  assert.equal(b.file!.name, 'base.tar.gz.enc');
  assert.ok(b.file!.bytes > 100_000 && /^[0-9a-f]{64}$/.test(b.file!.sha256));
  assert.ok(b.consistent_at && b.end_lsn && b.start_lsn);
  // The first base backup is taken automatically as soon as WAL streams; the window starts there.
  const all = (await s.pitr.bases()).filter((x) => x.state === 'completed');
  assert.ok(
    all.some((x) => x.kind === 'scheduled'),
    'a first base backup was taken automatically',
  );
  const w = await s.pitr.window();
  assert.equal(w.from, all.at(-1)!.consistent_at);
});

test('recover to a moment: the prepared directory replays exactly to the target', async (t) => {
  await s.ctx.db.query(`INSERT INTO public.ledger (note) SELECT 'before ' || g FROM generate_series(1, 10) g`);
  const expected = (await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.ledger`)).rows[0].n;
  // Microseconds matter: the insert above can commit within the same millisecond.
  const target = (
    await s.ctx.db.query(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t`)
  ).rows[0].t as string;
  await new Promise((r) => setTimeout(r, 30));
  await s.ctx.db.query(`DELETE FROM public.ledger WHERE id % 2 = 0`); // the "mistake"

  const dir = `${DIR}-recovered-time`;
  await rm(dir, { recursive: true, force: true });
  const rec = await s.pitr.prepare({ target, directory: dir });
  assert.equal(rec.state, 'completed', rec.error);
  assert.ok(existsSync(path.join(dir, 'recovery.signal')));
  const conf = await readFile(path.join(dir, 'postgresql.auto.conf'), 'utf8');
  assert.ok(conf.includes(`recovery_target_time = '${pgRecoveryTime(target)}'`), conf);
  assert.ok(conf.includes(`restore_command = 'test -f "bauta_wal/%f"`));
  assert.ok(rec.wal_segments! >= 1);
  assert.ok((await readFile(path.join(dir, 'RECOVERY.md'), 'utf8')).includes(target));
  assert.equal((await s.pitr.recovery(rec.id)).state, 'completed');

  if (!PG_CTL) {
    t.diagnostic('not started: no same-version PostgreSQL server binaries, or running as root');
  } else {
    const n = await withRecovered(
      dir,
      async (c) => (await c.query(`SELECT count(*)::int AS n FROM public.ledger`)).rows[0].n,
    );
    assert.equal(n, expected, 'every row from before the mistake is back');
  }
  await rm(dir, { recursive: true, force: true });
});

test('recover to a named restore point', async () => {
  const point = await s.pitr.createPoint('before the cleanup', 'test');
  const count = (await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.ledger`)).rows[0].n;
  await s.ctx.db.query(`TRUNCATE public.ledger`);
  const dir = `${DIR}-recovered-point`;
  await rm(dir, { recursive: true, force: true });
  const rec = await s.pitr.prepare({ pointId: point.id, directory: dir });
  assert.equal(rec.state, 'completed', rec.error);
  assert.deepEqual(rec.point, { id: point.id, name: 'before the cleanup' });
  assert.equal(rec.target_time, point.created_at);
  if (PG_CTL) {
    const n = await withRecovered(
      dir,
      async (c) => (await c.query(`SELECT count(*)::int AS n FROM public.ledger`)).rows[0].n,
    );
    assert.equal(n, count);
  }
  await rm(dir, { recursive: true, force: true });
});

test('a salt file removed while archiving comes back with the salt in use, not a new one', async () => {
  const file = path.join(DIR, 'pitr', 'key.json');
  const salt = JSON.parse(await readFile(file, 'utf8')).salt;
  await rm(file);
  await s.ctx.db.query(`INSERT INTO public.ledger (note) VALUES ('salt check')`);
  await admin('SELECT pg_switch_wal()');
  await s.pitr.tick();
  for (let i = 0; i < 40 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 250));
  // A new salt would no longer match the key the archive is encrypted with, and recovery would
  // read every file as garbage ("incorrect header check").
  assert.equal(JSON.parse(await readFile(file, 'utf8')).salt, salt);
});

test('the archive is copied off-site, and recovery works after the local archive is deleted (M2.1)', async (t) => {
  const s3 = await startFakeS3('pitr-offsite');
  const cfg = s.ctx.cfg.backups;
  cfg.s3 = {
    backend: 's3',
    endpoint: s3.url,
    region: 'us-east-1',
    bucket: s3.bucket,
    accessKeyId: s3.accessKeyId,
    secretAccessKey: s3.secretAccessKey,
    forcePathStyle: true,
    prefix: 'prod/',
  };
  const moved = `${DIR}-moved-aside`;
  try {
    await s.ctx.db.query(`INSERT INTO public.ledger (note) SELECT 'offsite ' || g FROM generate_series(1, 5) g`);
    const expected = (await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.ledger`)).rows[0].n;
    const target = (
      await s.ctx.db.query(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t`)
    ).rows[0].t as string;
    await new Promise((r) => setTimeout(r, 30));
    await s.ctx.db.query(`DELETE FROM public.ledger`);
    await admin('SELECT pg_switch_wal()');
    await s.pitr.tick();
    const state = await s.pitr.syncOffsite();
    assert.equal(state?.error, null, JSON.stringify(state));
    const keys = [...s3.objects.keys()];
    assert.ok(
      keys.some((k) => k.startsWith('prod/pitr/wal/') && k.endsWith('.gz.enc')),
      keys.join(' '),
    );
    assert.ok(
      keys.some((k) => /^prod\/pitr\/base\/[^/]+\/status\.json$/.test(k)),
      keys.join(' '),
    );
    assert.ok(keys.includes('prod/pitr/key.json'));
    // A sync with nothing new locally uploads nothing. The switched segment can finish archiving
    // just after the first sync, so let the archive settle first.
    let before = state!.uploaded_files;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 250));
      await s.pitr.tick();
      const now = (await s.pitr.syncOffsite())!.uploaded_files;
      if (now === before) break;
      before = now;
    }
    assert.equal((await s.pitr.syncOffsite())!.uploaded_files, before);
    const status = (await api('GET', '/admin/v1/backups/pitr')).json();
    assert.equal(status.offsite.error, null);
    assert.ok(status.offsite.wal_files >= 1 && status.offsite.bases >= 1, JSON.stringify(status.offsite));

    // The server's disk loses the archive: the WAL, the base backups and the key salt.
    await rm(moved, { recursive: true, force: true });
    await mkdir(moved, { recursive: true });
    for (const d of ['wal', 'base', 'key.json']) await rename(path.join(DIR, 'pitr', d), path.join(moved, d));
    assert.equal((await s.pitr.bases()).length, 0);

    const dir = `${DIR}-recovered-offsite`;
    await rm(dir, { recursive: true, force: true });
    const rec = await s.pitr.prepare({ target, directory: dir });
    assert.equal(rec.state, 'completed', rec.error);
    assert.match(
      rec.details.join(' '),
      /Fetched from off-site first: \d+ base backup\(s\), \d+ WAL file\(s\), the key salt/,
    );
    assert.ok((await s.pitr.bases()).length >= 1, 'the base backups are back locally');
    if (!PG_CTL) t.diagnostic('not started: no same-version PostgreSQL server binaries, or running as root');
    else {
      const n = await withRecovered(
        dir,
        async (c) => (await c.query(`SELECT count(*)::int AS n FROM public.ledger`)).rows[0].n,
      );
      assert.equal(n, expected, 'recovered from the off-site copy alone');
    }
    await rm(dir, { recursive: true, force: true });
  } finally {
    cfg.s3 = null;
    await rm(moved, { recursive: true, force: true });
    await s3.close();
  }
});

test('the recovery drill proves recovery is exact, or says why it could not run', async () => {
  const d = await s.pitr.drill();
  if (PG_CTL) {
    assert.equal(d.state, 'completed', `${d.error} ${d.details.join(' ')}`);
    assert.match(d.details.join(' '), /recovery is exact/);
  } else {
    assert.equal(d.state, 'skipped', d.error);
    assert.match(d.details.join(' '), /not started/);
  }
  assert.ok(d.duration_ms! > 0);
  assert.equal(
    (await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.recovery_points WHERE name LIKE '__bauta drill%'`))
      .rows[0].n,
    0,
    'drill markers are cleaned up',
  );
  assert.ok(!existsSync(path.join(DIR, 'pitr/drills', d.id)));
});

test('drills run on PITR_DRILL_SCHEDULE; the PITR alert kinds measure what they say (M2.2)', async () => {
  const cfg = s.ctx.cfg.backups.pitr;
  assert.equal(await s.pitr.nextDrillAt(), null, 'no schedule: no scheduled drill');
  cfg.drillSchedule = '@daily';
  try {
    // No scheduled drill yet: one is due now, and the next tick starts it on this (the leader) server.
    const due = await s.pitr.nextDrillAt();
    assert.ok(due && due.getTime() <= Date.now());
    const before = (await s.pitr.recoveries()).filter((r) => r.kind === 'drill').length;
    await until(
      'the scheduled drill',
      async () => {
        (s.pitr as unknown as { ticks: number }).ticks = 0; // the slow checks run on this tick
        await s.pitr.tick();
        const drills = (await s.pitr.recoveries()).filter((r) => r.kind === 'drill' && r.scheduled);
        return drills.length > 0 && drills[0].state !== 'running';
      },
      120_000,
    );
    const drills = (await s.pitr.recoveries()).filter((r) => r.kind === 'drill');
    assert.equal(drills.length, before + 1);
    assert.ok(['completed', 'skipped'].includes(drills[0].state), drills[0].error);
    // The next one is a day after it, not now.
    const next = await s.pitr.nextDrillAt();
    assert.ok(next && next.getTime() > Date.now(), String(next));
  } finally {
    cfg.drillSchedule = null;
  }

  const rule = (kind: string) => ({
    id: 'r',
    name: kind,
    kind,
    params: {},
    threshold: 0,
    window_min: 5,
    severity: 'warning' as const,
    channels: [],
    enabled: true,
    public: false,
  });
  await s.pitr.refreshStats();
  assert.equal(await s.alerts.measure(rule('pitr_streaming')), 0, 'the stream is running');
  const retained = await s.alerts.measure(rule('wal_slot_retained_bytes'));
  assert.equal(retained, s.pitr.stats.retainedBytes);
  assert.ok(retained! >= 0);
  assert.equal(await s.alerts.measure(rule('replica_lag_bytes')), 0, 'no replicas here; the WAL receiver is not one');
  const age = await s.alerts.measure(rule('drill_age_days'));
  if (s.pitr.stats.lastPassedDrillAt) assert.ok(age! < 1, String(age));
  else assert.equal(age, 1e6, 'no drill has passed (PostgreSQL could not be started here)');
  // A stopped stream reads 1.
  const saved = s.pitr.stats.slotActive;
  s.pitr.stats.slotActive = false;
  assert.equal(await s.alerts.measure(rule('pitr_streaming')), 1);
  s.pitr.stats.slotActive = saved;
});

test('measured recovery objectives come from the live stream and real drills (M2.4)', async () => {
  const st = (
    await s.app.inject({
      method: 'GET',
      url: '/admin/v1/backups/pitr',
      headers: { authorization: `Bearer ${service}` },
    })
  ).json();
  const o = st.objectives;
  assert.ok(o, JSON.stringify(st).slice(0, 300));
  assert.equal(typeof o.rpo.local_seconds, 'number', 'the stream is up, so its lag is measured');
  assert.ok(o.rpo.local_seconds >= 0 && o.rpo.local_seconds < 60, String(o.rpo.local_seconds));
  const passed = (await s.pitr.recoveries()).filter((r) => r.kind === 'drill' && r.state === 'completed');
  if (passed.length) {
    assert.equal(o.rto.drills, Math.min(10, passed.length));
    assert.equal(o.rto.last_ms, passed[0].duration_ms);
    assert.ok(o.rto.median_ms > 0 && o.rto.max_ms >= o.rto.median_ms);
  } else assert.equal(o.rto, null, 'no drill passed here (no PostgreSQL server binaries)');
  assert.equal(o.rpo.offsite_seconds, null, 'off-site copies are off in this test now');
});

test('the API: status, validation, restore points, recover, audit; service key only', async () => {
  const anon = await s.ctx.jwt.anonKey;
  assert.equal((await api('GET', '/admin/v1/backups/pitr', undefined, anon)).statusCode, 403);
  const st = await api('GET', '/admin/v1/backups/pitr');
  assert.equal(st.statusCode, 200, st.body);
  const body = JSON.parse(st.body);
  assert.equal(body.settings.enabled, true);
  assert.equal(body.slot.active, true);
  assert.ok(body.window.from && body.bases.length >= 1);
  assert.ok(body.points.some((p: { name: string }) => p.name === 'before the cleanup'));
  assert.ok(!body.points.some((p: { name: string }) => p.name.startsWith('__')), 'internal markers are hidden');

  for (const [payload, code] of [
    [{ target_time: '2026-01-01T10:00:00' }, 400], // no time zone
    [{ target_time: 'yesterday' }, 400],
    [{ target_time: new Date(Date.now() + 3_600_000).toISOString() }, 400], // future
    [{ target_time: '2001-01-01T00:00:00Z' }, 409], // before the window
    [{ point_id: 999999 }, 404],
    [{ target_time: new Date(Date.now() - 1000).toISOString(), directory: 'relative/path' }, 400],
  ] as const) {
    const r = await api('POST', '/admin/v1/backups/pitr/recover', payload);
    assert.equal(r.statusCode, code, `${JSON.stringify(payload)} → ${r.body}`);
  }
  assert.equal((await api('POST', '/admin/v1/backups/pitr/points', { name: '' })).statusCode, 400);
  const p = await api('POST', '/admin/v1/backups/pitr/points', { name: 'release 2.3' });
  assert.equal(p.statusCode, 201, p.body);

  const dir = `${DIR}-recovered-api`;
  await rm(dir, { recursive: true, force: true });
  const r = await api('POST', '/admin/v1/backups/pitr/recover', { point_id: JSON.parse(p.body).id, directory: dir });
  assert.equal(r.statusCode, 202, r.body);
  const { id } = JSON.parse(r.body);
  await until('the recovery', async () => (await s.pitr.recovery(id)).state !== 'running');
  assert.equal((await s.pitr.recovery(id)).state, 'completed');
  const got = await api('GET', `/admin/v1/backups/pitr/recoveries/${id}`);
  assert.equal(JSON.parse(got.body).directory, dir);
  assert.equal((await api('GET', '/admin/v1/backups/pitr/recoveries/nope')).statusCode, 404);
  assert.equal(
    (await api('DELETE', '/admin/v1/backups/pitr/slot')).statusCode,
    409,
    'the slot cannot be dropped while PITR is on',
  );
  const audit = await s.ctx.db.query(`SELECT action FROM bauta.audit_log WHERE action LIKE 'pitr.%'`);
  const actions = audit.rows.map((x) => x.action);
  assert.ok(actions.includes('pitr.point.create') && actions.includes('pitr.recover'), String(actions));
  await rm(dir, { recursive: true, force: true });
});

test('retention keeps the base backups the window needs, and the WAL from the oldest of them', async () => {
  const second = await s.pitr.createBase('manual');
  assert.equal(second.state, 'completed', second.error);
  const before = await s.pitr.bases();
  assert.ok(before.length >= 2);
  // 30 days from now, everything is older than the 7-day window: only the newest base remains.
  const removed = await s.pitr.prune(Date.now() + 30 * 86_400_000);
  const after = (await s.pitr.bases()).filter((b) => b.state === 'completed');
  assert.deepEqual(
    after.map((b) => b.id),
    [second.id],
  );
  assert.equal(removed.bases.length, before.filter((b) => b.state === 'completed').length - 1);
  const size = second.wal_segment_size;
  const { lsnSegment, segmentNumber } = await import('../../src/backup/pitr.js');
  for (const f of await readdir(path.join(DIR, 'pitr/wal'))) {
    const name = f.slice(0, 24);
    if (/^[0-9A-F]{24}$/.test(name)) assert.ok(segmentNumber(name, size) >= lsnSegment(second.start_lsn, size));
  }
  // Moments before the remaining base backup are now out of reach.
  const r = await api('POST', '/admin/v1/backups/pitr/recover', { target_time: before.at(-1)!.started_at });
  assert.equal(r.statusCode, 409);
});

test('Sentinel flags a stopped WAL stream and an orphaned slot', async () => {
  const stats = { ...s.pitr.stats };
  s.pitr.stats.slotActive = false;
  s.pitr.stats.notStreamingSince = Date.now() - 10 * 60_000;
  assert.ok((await s.ctx.auditor.audit()).some((f) => f.id === 'pitr-not-streaming' && f.level === 'high'));
  s.ctx.cfg.backups.pitr.enabled = false;
  s.pitr.stats.slotExists = true;
  s.pitr.stats.retainedBytes = 5 * 1048576;
  assert.ok((await s.ctx.auditor.audit()).some((f) => f.id === 'pitr-slot-orphaned'));
  s.ctx.cfg.backups.pitr.enabled = true;
  Object.assign(s.pitr.stats, stats);
});

test('Sentinel flags WAL without a base backup, and a failed recovery drill', async () => {
  await s.pitr.refreshStats();
  const stats = { ...s.pitr.stats };
  const ids = async () => (await s.ctx.auditor.audit()).map((f) => `${f.id}:${f.level}`);
  // Streaming, but no base backup to start a recovery from.
  Object.assign(s.pitr.stats, { slotActive: true, completedBases: 0, notStreamingSince: 0 });
  assert.ok((await ids()).includes('pitr-no-base:medium'));
  s.pitr.stats.completedBases = 1;
  assert.ok(!(await ids()).includes('pitr-no-base:medium'));
  Object.assign(s.pitr.stats, stats);

  // The newest drill failed: read back from the recoveries directory like any drill.
  const file = path.join(DIR, 'pitr/recoveries/29991231T235959Z-abcdef.json');
  await writeFile(
    file,
    JSON.stringify({
      id: '29991231T235959Z-abcdef',
      kind: 'drill',
      state: 'failed',
      target_time: new Date().toISOString(),
      started_at: new Date().toISOString(),
      error: 'recovered row count differs',
    }),
  );
  try {
    await s.pitr.refreshStats();
    assert.equal(s.pitr.stats.lastDrill, 'failed');
    assert.ok((await ids()).includes('pitr-drill-failed:high'));
  } finally {
    await rm(file);
  }
  await s.pitr.refreshStats();
  assert.notEqual(s.pitr.stats.lastDrill, 'failed');
  assert.ok(!(await ids()).some((x) => x.startsWith('pitr-drill-failed')));
});

test('one-click restore to a moment: into a new database, then in place', async (t) => {
  await s.ctx.db.query(`TRUNCATE public.ledger RESTART IDENTITY`);
  await s.ctx.db.query(`INSERT INTO public.ledger (note) SELECT 'kept ' || g FROM generate_series(1, 7) g`);
  const target = (
    await s.ctx.db.query(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t`)
  ).rows[0].t as string;
  await new Promise((r) => setTimeout(r, 30));
  await s.ctx.db.query(`DELETE FROM public.ledger WHERE id % 2 = 1`); // the mistake: 4 of 7 rows gone

  // Checked before anything starts: an in-place restore needs confirming.
  const unconfirmed = await api('POST', '/admin/v1/backups/pitr/restore', { target_time: target, mode: 'in_place' });
  assert.equal(unconfirmed.statusCode, 400);
  assert.equal(unconfirmed.json().code, 'confirmation_required');
  assert.equal(
    (await api('POST', '/admin/v1/backups/pitr/restore', { target_time: target, mode: 'sideways' })).statusCode,
    400,
  );

  const started = await api('POST', '/admin/v1/backups/pitr/restore', {
    target_time: target,
    mode: 'new_database',
    database: `${DB}_rewound`,
  });
  if (!PG_CTL) {
    // Running the recovered database needs same-version server binaries and a non-root user.
    assert.equal(started.statusCode, 409, started.body);
    assert.equal(started.json().code, 'pitr_restore_unavailable');
    t.diagnostic('restore not run: no same-version PostgreSQL server binaries, or running as root');
    return;
  }
  assert.equal(started.statusCode, 202, started.body);
  let rec = await s.pitr.recovery(started.json().id);
  await until(
    'the restore into a new database',
    async () => {
      rec = await s.pitr.recovery(started.json().id);
      return rec.state !== 'running';
    },
    180_000,
  );
  assert.equal(rec.state, 'completed', `${rec.error} ${rec.details.join(' ')}`);
  assert.equal(rec.kind, 'restore');
  assert.equal(rec.database, `${DB}_rewound`);
  const u = new URL(ADMIN_URL);
  u.pathname = `/${DB}_rewound`;
  const c = new pg.Client({ connectionString: u.toString() });
  await c.connect();
  try {
    assert.equal((await c.query(`SELECT count(*)::int AS n FROM public.ledger`)).rows[0].n, 7);
  } finally {
    await c.end();
    await admin(`DROP DATABASE IF EXISTS ${DB}_rewound WITH (FORCE)`);
  }
  // The live database still has the mistake.
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.ledger`)).rows[0].n, 3);

  const inPlace = await api('POST', '/admin/v1/backups/pitr/restore', {
    target_time: target,
    mode: 'in_place',
    confirm: 'restore',
  });
  assert.equal(inPlace.statusCode, 202, inPlace.body);
  await until(
    'the in-place restore',
    async () => {
      rec = await s.pitr.recovery(inPlace.json().id);
      return rec.state !== 'running';
    },
    180_000,
  );
  assert.equal(rec.state, 'completed', `${rec.error} ${rec.details.join(' ')}`);
  assert.ok(rec.safety_backup, 'a safety backup was taken first');
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.ledger`)).rows[0].n, 7);
  // The audit log went back to the target too; the restore is recorded again once done.
  await until('the completed restore in the audit log', async () =>
    Boolean((await s.ctx.db.query(`SELECT 1 FROM bauta.audit_log WHERE action = 'pitr.restore.completed'`)).rowCount),
  );
  assert.ok(!existsSync(path.join(DIR, 'pitr/restores', rec.id)), 'the work folder is removed');
});
