import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { BackupService } from '../../src/backup/service.js';
import { loadConfig } from '../../src/config.js';
import { Database } from '../../src/db/index.js';
import { applyMigrations, coreMigrationsDir, listMigrations } from '../../src/db/migrate.js';
import { createServer, type Server } from '../../src/server.js';
import { rollback, upgrade, type Api, type UpgradeRuntime } from '../../src/ops/upgrade.js';
import { freshServer } from './helpers.js';

/**
 * The upgrade's safety logic against real servers, backups and restores. Each "version" is the
 * same code with its own migrations folder; a version can be made to fail at start-up.
 */
const DB = 'stopalava_test_upgrade';
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
let work: string;
let rt: TestRuntime;

const VERSIONS: Record<string, { sql: string[]; boots: (db: pg.Client) => Promise<boolean> }> = {
  '1.0.0': {
    sql: ['CREATE TABLE public.notes (id serial PRIMARY KEY, body text NOT NULL);'],
    // The old version can't run on a schema the 5.0.0 migration changed.
    boots: async (c) => (await c.query(`SELECT to_regclass('public.v5_marker') IS NULL AS ok`)).rows[0].ok,
  },
  '2.0.0': {
    sql: ['ALTER TABLE public.notes ADD COLUMN pinned boolean NOT NULL DEFAULT false;'],
    boots: async () => true,
  },
  '3.0.0': {
    sql: ['ALTER TABLE public.notes ADD COLUMN nope int REFERENCES public.missing (id);'],
    boots: async () => true,
  },
  '4.0.0': { sql: ['CREATE INDEX notes_body_idx ON public.notes (body);'], boots: async () => false },
  '5.0.0': {
    sql: ['CREATE TABLE public.v5_marker (id int); ALTER TABLE public.notes RENAME COLUMN body TO content;'],
    boots: async () => false,
  },
};
/** Each version's migrations include the previous versions' (as a release would). */
const order = Object.keys(VERSIONS);
const migrationsOf = (v: string) =>
  order
    .slice(0, order.indexOf(v) + 1)
    .filter((x) => x !== '3.0.0' || v === '3.0.0') // the broken release is never part of a later one
    .map((x) => ({
      name: `${String(order.indexOf(x) + 1).padStart(4, '0')}_v${x.replace(/\./g, '_')}.sql`,
      sql: VERSIONS[x].sql.join('\n'),
    }));

class TestRuntime implements UpgradeRuntime {
  version = '1.0.0';
  server: Server | null = null;
  restored: string[] = [];
  pulled: string[] = [];
  dropped: string[] = [];
  service = '';

  async dirFor(v: string) {
    const dir = path.join(work, 'versions', v);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    for (const m of migrationsOf(v)) await writeFile(path.join(dir, m.name), m.sql);
    return dir;
  }
  async currentVersion() {
    return this.version;
  }
  async pull(v: string) {
    if (!VERSIONS[v]) throw new Error(`manifest for ${v} not found`);
    this.pulled.push(v);
  }
  async rehearse(v: string, database: string) {
    const u = new URL(process.env.DATABASE_URL!);
    u.pathname = `/${database}`;
    const pool = new pg.Pool({ connectionString: u.toString(), max: 2 });
    try {
      await applyMigrations(pool, [
        { source: 'core', files: await listMigrations(coreMigrationsDir()) },
        { source: 'app', files: await listMigrations(await this.dirFor(v)) },
      ]);
      return { ok: true, output: 'migrated' };
    } catch (e) {
      return { ok: false, output: (e as Error).message };
    } finally {
      await pool.end();
    }
  }
  async dropDatabase(name: string) {
    const c = new pg.Client({ connectionString: ADMIN_URL });
    await c.connect();
    await c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await c.end();
    this.dropped.push(name);
  }
  async switchTo(v: string) {
    await this.server?.close();
    this.server = null;
    this.version = v;
    process.env.MIGRATIONS_DIR = await this.dirFor(v);
    const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    const boots = await VERSIONS[v].boots(db).finally(() => db.end());
    if (!boots) {
      // Like a release that migrates and then crashes: the schema changes, the server doesn't come up.
      const d = new Database(process.env.DATABASE_URL!, 2);
      await d.migrate(process.env.MIGRATIONS_DIR).catch(() => {});
      await d.close();
      return;
    }
    this.server = await createServer(loadConfig(), { logger: false });
  }
  async restoreBackup(_v: string, id: string) {
    await this.server?.close();
    this.server = null;
    const cfg = loadConfig();
    const db = new Database(cfg.databaseUrl, 2);
    try {
      await new BackupService(cfg, db, { info() {}, warn() {}, error() {} } as never).replaceDatabase(id);
      this.restored.push(id);
      return { ok: true, output: 'restored' };
    } catch (e) {
      return { ok: false, output: (e as Error).message };
    } finally {
      await db.close();
    }
  }
  api(): Api {
    return {
      request: async <T>(method: string, url: string, body?: unknown) => {
        if (!this.server) throw new Error('server down');
        const r = await this.server.app.inject({
          method: method as 'GET',
          url,
          payload: body as object,
          headers: { apikey: this.service },
        });
        if (r.statusCode >= 400) throw new Error(`${method} ${url}: ${r.statusCode} ${r.body}`);
        return JSON.parse(r.body) as T;
      },
      ready: async () => {
        if (!this.server) return null;
        const r = await this.server.app.inject({ url: '/health/ready' });
        return { ready: r.statusCode === 200, version: this.version };
      },
    };
  }
}

const notes = async () => {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    return (
      await c.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'notes' ORDER BY 1`)
    ).rows.map((r) => r.column_name);
  } finally {
    await c.end();
  }
};

before(async () => {
  work = await mkdtemp(path.join(tmpdir(), 'stopalava-upgrade-'));
  rt = new TestRuntime();
  const first = await freshServer(DB, { MIGRATIONS_DIR: await rt.dirFor('1.0.0'), BACKUP_SCHEDULE: 'off' });
  rt.server = first;
  rt.service = await first.ctx.jwt.serviceKey;
  await first.ctx.db.query(`INSERT INTO public.notes (body) VALUES ('keep me'), ('and me')`);
});

after(async () => {
  await rt.server?.close();
  // Exact restores keep the replaced database renamed; drop this test's.
  const c = new pg.Client({ connectionString: ADMIN_URL });
  await c.connect();
  for (const r of (await c.query(`SELECT datname FROM pg_database WHERE datname LIKE '${DB}_before_%'`)).rows)
    await c.query(`DROP DATABASE IF EXISTS "${r.datname}" WITH (FORCE)`);
  await c.end();
  delete process.env.MIGRATIONS_DIR;
  await rm(work, { recursive: true, force: true });
});

const opts = (to: string) => ({
  to,
  readyTimeoutMs: 1500,
  pollMs: 50,
  force: true,
  stateFile: path.join(work, '.upgrade.json'),
});

test('a good upgrade: backup, rehearsal on a copy, switch, ready', async () => {
  const st = await upgrade(rt, rt.api(), opts('2.0.0'));
  assert.equal(st.status, 'completed', JSON.stringify(st.steps));
  assert.deepEqual(
    st.steps.map((s) => s.step),
    ['preflight', 'pull', 'backup', 'rehearsal', 'switch'],
  );
  assert.match(st.steps[2].detail, /restore test passed/);
  assert.deepEqual(await notes(), ['body', 'id', 'pinned']);
  assert.equal(rt.dropped.length, 1, 'the rehearsal copy is dropped');
  const saved = JSON.parse(await readFile(path.join(work, '.upgrade.json'), 'utf8'));
  assert.equal(saved.status, 'completed');
});

test('a release that does not exist is refused before anything happens', async () => {
  const st = await upgrade(rt, rt.api(), opts('9.9.9'));
  assert.equal(st.status, 'aborted');
  assert.equal(st.steps.at(-1)!.step, 'pull');
  assert.equal(rt.version, '2.0.0');
});

test('migrations that fail on a copy of the data stop the upgrade: nothing changes', async () => {
  const st = await upgrade(rt, rt.api(), opts('3.0.0'));
  assert.equal(st.status, 'aborted');
  const r = st.steps.find((s) => s.step === 'rehearsal')!;
  assert.equal(r.ok, false);
  assert.match(r.detail, /missing/);
  assert.equal(rt.version, '2.0.0', 'still the old version');
  assert.deepEqual(await notes(), ['body', 'id', 'pinned']);
  assert.equal(rt.dropped.length, 2);
});

test('a version that does not start is rolled back automatically', async () => {
  const st = await upgrade(rt, rt.api(), opts('4.0.0'));
  assert.equal(st.status, 'rolled_back', JSON.stringify(st.steps));
  assert.equal(rt.version, '2.0.0');
  assert.ok((await rt.api().ready())?.ready);
});

test('when the old version cannot start either, the safety backup is restored', async () => {
  await rt.switchTo('1.0.0'); // reset to the first version for this scenario
  const st = await upgrade(rt, rt.api(), opts('5.0.0'));
  assert.equal(st.status, 'restored', JSON.stringify(st.steps));
  assert.deepEqual(rt.restored, [st.backup]);
  assert.equal(rt.version, '1.0.0');
  assert.ok((await rt.api().ready())?.ready);
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    assert.deepEqual(
      (await c.query(`SELECT body FROM public.notes ORDER BY id`)).rows.map((r) => r.body),
      ['keep me', 'and me'],
      'the data is back as it was',
    );
  } finally {
    await c.end();
  }
});

test('rollback on request starts the previous version again', async () => {
  const st = await upgrade(rt, rt.api(), opts('2.0.0'));
  assert.equal(st.status, 'completed');
  const back = await rollback(rt, rt.api(), path.join(work, '.upgrade.json'), { readyTimeoutMs: 1500, pollMs: 50 });
  assert.equal(back.status, 'rolled_back');
  assert.equal(rt.version, '1.0.0');
});
