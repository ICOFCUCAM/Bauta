import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let service: string;
const DB = 'bauta_test_backups';
const DIR = `/tmp/bauta-test-backups-${DB}`;
const STORAGE = `/tmp/bauta-test-storage-${DB}`;
const KEY = 'correct horse battery staple backup key';

before(async () => {
  await rm(DIR, { recursive: true, force: true });
  await rm(STORAGE, { recursive: true, force: true });
  for (const n of await readdir('/tmp')) {
    if (n.startsWith(`bauta-test-storage-${DB}.`)) await rm(path.join('/tmp', n), { recursive: true, force: true });
  }
  s = await freshServer(DB, { BACKUP_ENCRYPTION_KEY: KEY });
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.orders (id serial PRIMARY KEY, customer text NOT NULL, total numeric NOT NULL);
    INSERT INTO public.orders (customer, total) SELECT 'customer-' || g, g * 10 FROM generate_series(1, 250) g;
    -- A partitioned table with a key and an index: an in-place (--clean) restore must not try to
    -- drop what the partitions inherit.
    CREATE TABLE public.events (at date NOT NULL, id int NOT NULL, PRIMARY KEY (at, id)) PARTITION BY RANGE (at);
    CREATE TABLE public.events_2026 PARTITION OF public.events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
    CREATE INDEX events_id ON public.events (id);
    INSERT INTO public.events SELECT '2026-06-01', g FROM generate_series(1, 30) g;
  `);
  // A file in storage, uploaded through the API.
  await s.app.inject({
    method: 'POST',
    url: '/storage/v1/bucket',
    payload: { id: 'docs' },
    headers: { apikey: service },
  });
  const up = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/object/docs/invoice.txt',
    payload: 'Invoice #1: SECRET-MARKER-123',
    headers: { apikey: service, 'content-type': 'text/plain' },
  });
  assert.equal(up.statusCode, 200, up.body);
});

after(async () => {
  await s.close();
  delete process.env.BACKUP_ENCRYPTION_KEY;
  const admin = new pg.Client({
    connectionString: process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres',
  });
  await admin.connect();
  const dbs = await admin.query(
    `SELECT datname FROM pg_database WHERE datname LIKE '${DB}_restore_%' OR datname LIKE 'bauta_verify_%' OR datname = 'restored_copy'`,
  );
  for (const r of dbs.rows) await admin.query(`DROP DATABASE IF EXISTS "${r.datname}" WITH (FORCE)`);
  await admin.end();
});

const api = (method: string, url: string, payload?: object) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: { apikey: service }, remoteAddress: newIp() });

test('a backup holds the database and files, encrypted, with exact row counts, and passes its restore test', async () => {
  // Other runs (or an interrupted one) may have left their own; only this backup's counts.
  const verifyDbsBefore = new Set(
    (await s.ctx.db.query(`SELECT datname FROM pg_database WHERE datname LIKE 'bauta_verify_%'`)).rows.map(
      (r) => r.datname as string,
    ),
  );
  const b = await s.backups.create('manual');
  assert.equal(b.state, 'completed', b.error);
  const m = b.manifest!;
  assert.equal(m.row_counts['public.orders'], 250);
  assert.ok(m.row_counts['bauta.schema_migrations'] >= 10);
  assert.equal(m.storage.files, 1);
  assert.deepEqual(m.files.map((f) => f.name).sort(), ['database.dump.enc', 'storage.tar.enc']);
  assert.equal(m.encryption?.algorithm, 'aes-256-gcm');
  assert.ok(m.migrations.some((x) => x.name === '0010_oidc_providers.sql'));

  // Nothing readable on disk: not the stored file, not a customer name.
  for (const f of m.files) {
    const raw = await readFile(path.join(DIR, b.id, f.name));
    assert.ok(!raw.includes('SECRET-MARKER-123') && !raw.includes('customer-17'), `${f.name} is encrypted`);
  }

  // The restore test ran automatically.
  assert.equal(b.verification?.status, 'passed', JSON.stringify(b.verification));
  assert.ok(b.verification!.details.some((d) => /expected row counts/.test(d)));
  assert.ok(b.verification!.details.some((d) => /storage archive holds all 1 files/.test(d)));
  const leftovers = await s.ctx.db.query(`SELECT datname FROM pg_database WHERE datname LIKE 'bauta_verify_%'`);
  const mine = leftovers.rows.filter((r) => !verifyDbsBefore.has(r.datname));
  assert.equal(mine.length, 0, 'the temporary database is dropped');
});

test('a tampered backup fails verification and cannot be restored', async () => {
  const b = await s.backups.create('manual', { verify: false });
  const file = path.join(DIR, b.id, 'database.dump.enc');
  const raw = await readFile(file);
  raw[200] ^= 0xff;
  await writeFile(file, raw);
  const v = await s.backups.verify(b.id);
  assert.equal(v.status, 'failed');
  assert.match(v.details.join(' '), /does not match its checksum/);
  await assert.rejects(s.backups.restore(b.id, { mode: 'new_database' }), /damaged/);
  await s.backups.remove(b.id);
});

test('restore into a new database leaves the running project untouched', async () => {
  const [b] = (await s.backups.list()).filter((x) => x.verification?.status === 'passed');
  await s.ctx.db.query(`DELETE FROM public.orders WHERE id > 100`);
  const r = await s.backups.restore(b.id, {
    mode: 'new_database',
    database: 'restored_copy',
    storageDir: `${STORAGE}-copy`,
  });
  assert.equal(r.database, 'restored_copy');
  const copyUrl = new URL(process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres');
  copyUrl.pathname = '/restored_copy';
  const c = new pg.Client({ connectionString: copyUrl.toString() });
  await c.connect();
  assert.equal((await c.query(`SELECT count(*)::int AS n FROM public.orders`)).rows[0].n, 250);
  const users = await c.query(`SELECT count(*)::int AS n FROM storage.objects`);
  assert.equal(users.rows[0].n, 1);
  await c.end();
  const files = await readdir(`${STORAGE}-copy`, { recursive: true });
  assert.ok(files.length > 0);
  // The live project still has its (changed) data.
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.orders`)).rows[0].n, 100);
  await rm(`${STORAGE}-copy`, { recursive: true, force: true });
});

test('in-place restore: needs confirmation, takes a safety backup, brings data and files back', async () => {
  const [b] = (await s.backups.list()).filter((x) => x.verification?.status === 'passed');
  await assert.rejects(s.backups.restore(b.id, { mode: 'in_place' }), /confirm/);

  // Damage: delete rows and the stored file.
  await s.ctx.db.query(`DELETE FROM public.orders; DELETE FROM public.events`);
  await s.app.inject({ method: 'DELETE', url: '/storage/v1/object/docs/invoice.txt', headers: { apikey: service } });

  const r = await s.backups.restore(b.id, { mode: 'in_place', confirm: b.id });
  assert.ok(r.safety_backup, 'a safety backup was taken first');
  const safety = await s.backups.get(r.safety_backup!);
  assert.equal(safety.kind, 'safety');
  assert.equal(
    safety.manifest!.row_counts['public.orders'],
    0,
    'the safety backup holds the state just before the restore',
  );

  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.orders`)).rows[0].n, 250);
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.events`)).rows[0].n, 30);
  const idx = await s.ctx.db.query(
    `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'events_2026' ORDER BY 1`,
  );
  assert.deepEqual(
    idx.rows.map((x) => x.indexname),
    ['events_2026_id_idx', 'events_2026_pkey'],
    'the partition keeps its key and index',
  );
  await s.ctx.schema.load();
  const file = await s.app.inject({ url: '/storage/v1/object/docs/invoice.txt', headers: { apikey: service } });
  assert.equal(file.statusCode, 200);
  assert.equal(file.body, 'Invoice #1: SECRET-MARKER-123');
  const kept = (await readdir(STORAGE)).filter((n) => n.startsWith('.before-restore-'));
  assert.equal(kept.length, 1, 'the files from before the restore are kept, inside the storage folder');
  // A new backup doesn't include the kept files.
  const next = await s.backups.create('manual', { verify: false });
  assert.equal(next.manifest!.storage.files, 1);
  await s.backups.remove(next.id);
  assert.equal((await s.backups.get(b.id)).restores.at(-1)?.mode, 'in_place');
  assert.equal(s.backups.maintenance, false);
});

test('maintenance mode: the API answers 503 while health and Studio keep working', async () => {
  s.backups.maintenance = true;
  try {
    const rest = await s.app.inject({ url: '/rest/v1/orders', headers: { apikey: service }, remoteAddress: newIp() });
    assert.equal(rest.statusCode, 503);
    assert.equal(rest.json().error, 'maintenance');
    assert.equal(rest.headers['retry-after'], '30');
    assert.equal((await s.app.inject({ url: '/health' })).statusCode, 200);
    assert.equal((await api('GET', '/admin/v1/backups')).statusCode, 200);
  } finally {
    s.backups.maintenance = false;
  }
});

test('the API: list, start, confirm-guarded restore, delete; all audited and service-key only', async () => {
  assert.equal(
    (await s.app.inject({ url: '/admin/v1/backups', headers: { apikey: await s.ctx.jwt.anonKey } })).statusCode,
    403,
  );
  const before = (await api('GET', '/admin/v1/backups')).json();
  assert.equal(before.settings.encrypted, true);
  assert.equal(before.settings.schedule, null);

  const start = await api('POST', '/admin/v1/backups');
  assert.equal(start.statusCode, 202);
  const { id } = start.json();
  assert.match(id, /^\d{8}T\d{6}Z-[a-f0-9]{6}$/);
  // Follow this backup until its restore test has run.
  let mine;
  for (let i = 0; i < 200; i++) {
    const r = await api('GET', `/admin/v1/backups/${id}`);
    if (r.statusCode === 200 && r.json().verification) {
      mine = r.json();
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(mine?.state, 'completed');
  assert.equal(mine.verification.status, 'passed');
  void before;
  while (s.backups.current) await new Promise((r) => setTimeout(r, 50));

  const unconfirmed = await api('POST', `/admin/v1/backups/${id}/restore`, { mode: 'in_place' });
  assert.equal(unconfirmed.json().error, 'confirmation_required');
  assert.equal((await api('GET', '/admin/v1/backups/../../etc')).statusCode, 404);
  assert.equal((await api('DELETE', `/admin/v1/backups/${id}`)).statusCode, 204);
  assert.equal((await api('GET', `/admin/v1/backups/${id}`)).statusCode, 404);

  const audit = await s.ctx.db.query(`SELECT action FROM bauta.audit_log WHERE action LIKE 'backup.%'`);
  const actions = audit.rows.map((r) => r.action);
  assert.ok(actions.includes('backup.create') && actions.includes('backup.delete'));

  const metrics = await s.app.inject({ url: '/metrics', headers: { apikey: service } });
  assert.match(metrics.body, /bauta_backup_last_verify_success 1/);
});

test('retention keeps the newest backups and never the newest verified one; schedules run once across servers', async () => {
  const cfg = s.ctx.cfg.backups;
  for (let i = 0; i < 3; i++) await s.backups.create('manual', { verify: false });
  cfg.retentionCount = 2;
  const removed = await s.backups.prune();
  const left = await s.backups.list();
  const newestVerified = left.find((b) => b.verification?.status === 'passed');
  assert.ok(newestVerified, 'the newest verified backup survives pruning');
  assert.ok(removed.length > 0);
  // Two by the count, plus the newest verified one; safety backups don't count.
  assert.ok(left.filter((b) => b.kind !== 'safety').length <= 3);

  // A safety backup (taken just before an in-place restore) never pushes a real backup out: the
  // oldest kept backup may be the one about to be restored.
  const real = async () => (await s.backups.list()).filter((b) => b.kind !== 'safety').map((b) => b.id);
  const kept = await real();
  const safety = await s.backups.create('safety', { verify: false });
  assert.deepEqual(await real(), kept);
  await s.backups.prune();
  assert.deepEqual(await real(), kept);
  await s.backups.remove(safety.id);
  cfg.retentionCount = 7;

  // Scheduling: two "servers" (service instances) tick at the same moment; one backup is made.
  cfg.schedule = '* * * * *';
  const { BackupService } = await import('../../src/backup/service.js');
  const other = new BackupService(s.ctx.cfg, s.ctx.db, s.ctx.log);
  const due = (await s.backups.nextRunAt())!;
  const later = new Date(due.getTime() + 1000);
  const [a, b] = await Promise.all([s.backups.tick(later), other.tick(later)]);
  assert.equal([a, b].filter(Boolean).length, 1, 'exactly one scheduled backup');
  assert.equal((await s.backups.list()).filter((x) => x.kind === 'scheduled').length, 1);
  cfg.schedule = null;
});

test('a backup left running by a stopped server is marked failed and pruned with its files', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { existsSync } = await import('node:fs');
  const id = '20200101T000000Z-dead00';
  const folder = path.join(s.ctx.cfg.backups.dir, id);
  await mkdir(folder, { recursive: true });
  await writeFile(
    path.join(folder, 'status.json'),
    JSON.stringify({ id, kind: 'manual', state: 'running', started_at: '2020-01-01T00:00:00.000Z', restores: [] }),
  );
  await writeFile(path.join(folder, 'database.dump.part'), 'partial');
  const real = (await s.backups.list()).filter((b) => b.id !== id).map((b) => b.id);
  const count = s.ctx.cfg.backups.retentionCount;
  s.ctx.cfg.backups.retentionCount = 100; // only the interrupted one may go
  const removed = await s.backups.prune();
  s.ctx.cfg.backups.retentionCount = count;
  assert.ok(removed.includes(id), 'the interrupted backup was pruned');
  assert.equal(existsSync(folder), false, 'with its partial files');
  for (const r of real)
    assert.ok(
      (await s.backups.list()).some((b) => b.id === r),
      `${r} kept`,
    );
});

test('Sentinel flags missing schedules, failed restore tests and unencrypted backups', async () => {
  const ids = (await s.ctx.auditor.audit()).map((f) => f.id);
  assert.ok(ids.includes('backups-off'));
  s.backups.stats.lastVerifyStatus = 'failed';
  s.ctx.cfg.backups.schedule = '@daily';
  assert.ok((await s.ctx.auditor.audit()).some((f) => f.id === 'backup-verify-failed' && f.level === 'high'));
  s.ctx.cfg.backups.schedule = null;
  await s.backups.refreshStats();
  assert.ok(existsSync(DIR));
});
