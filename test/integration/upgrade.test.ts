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
import { execFileSync } from 'node:child_process';
import { generateSigningKey, signLicence } from '../../src/licensing/format.js';
import { fetchRelease, readReleaseState } from '../../src/ops/release.js';

/**
 * The upgrade's safety logic against real servers, backups and restores. Each "version" is the
 * same code with its own migrations folder; a version can be made to fail at start-up.
 */
const DB = 'bauta_test_upgrade';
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
  /** The digest each pulled version turns out to have (a registry serving another image: change it). */
  digestOf: (v: string, asked?: string) => string | undefined = (_v, asked) => asked;
  switchedDigests: (string | undefined)[] = [];
  async pull(v: string, digest?: string) {
    if (!VERSIONS[v]) throw new Error(`manifest for ${v} not found`);
    this.pulled.push(v);
    return { digest: this.digestOf(v, digest) };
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
  async switchTo(v: string, digest?: string) {
    this.switchedDigests.push(digest);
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
  work = await mkdtemp(path.join(tmpdir(), 'bauta-upgrade-'));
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

// --- Signed releases (L6) and update authorisation (L10) --------------------------------------

const IMAGE = 'ghcr.io/icofcucam/bauta';
const digestFor = (v: string) => `sha256:${Buffer.from(v).toString('hex').padEnd(64, '0').slice(0, 64)}`;
const script = path.resolve('scripts/sign-release.mjs');
let releaseKey: { kid: string; raw: string; pem: string };
let otherKey: typeof releaseKey;
const lkey = generateSigningKey();
const INSTALL = '0b9d5e8e-6b0e-4d3f-9a59-2f2a5d1c7e11';
const DAY = 86_400_000;
const licenceText = (expires: number) =>
  signLicence(
    {
      v: 1,
      kid: 'lic-upgrade',
      id: 'lic_upgrade1234',
      licensee: 'Acme Ltd',
      plan: 'professional',
      edition: 'self-hosted',
      installations: [INSTALL],
      entitlements: { production_installations: 1, projects: 5, studio_members: null, features: [] },
      issued_at: new Date(Date.now() - 400 * DAY).toISOString(),
      starts_at: new Date(Date.now() - 400 * DAY).toISOString(),
      expires_at: new Date(expires).toISOString(),
      grace_days: 30,
    },
    lkey.privateKeyPem,
  );
const keygen = (kid: string) => {
  const pem = path.join(work, `${kid}.pem`);
  const out = execFileSync('node', [script, 'keygen', '--out', pem, '--kid', kid], { encoding: 'utf8' });
  return { kid, raw: /'([A-Za-z0-9_-]{43})'/.exec(out)![1], pem };
};
const sign = (v: string, key = releaseKey) => {
  const out = path.join(work, 'releases', `${key.kid}-${v}.json`);
  execFileSync('node', [
    script,
    'sign',
    '--version',
    v,
    '--digest',
    digestFor(v),
    '--kid',
    key.kid,
    '--key',
    key.pem,
    '--out',
    out,
  ]);
  return out;
};

let licence: string | null;
let licenceDown = false;
const signed = (
  to: string,
  o: {
    manifest?: (v: string) => Promise<{ manifest: Buffer; signature: string } | null>;
    production?: boolean;
    allowUnsigned?: boolean;
    allowDowngrade?: boolean;
  } = {},
) => ({
  ...opts(to),
  verify: {
    fetch: o.manifest ?? ((v: string) => fetchRelease(sign(v))),
    image: IMAGE,
    releaseStateFile: path.join(work, '.release-state.json'),
    production: o.production ?? true,
    allowUnsigned: o.allowUnsigned,
    allowDowngrade: o.allowDowngrade,
    trusted: { [releaseKey.kid]: releaseKey.raw },
  },
  licence: {
    required: o.production ?? true,
    source: {
      read: async () => {
        if (licenceDown) throw new Error('connect ECONNREFUSED');
        return { licence, installation_id: INSTALL };
      },
    },
    cacheFile: path.join(work, '.licence-cache.json'),
    trusted: { 'lic-upgrade': lkey.publicKey },
  },
});

test('signed releases: a verified, licensed upgrade runs the image pinned by its signed digest', async () => {
  await mkdir(path.join(work, 'releases'), { recursive: true });
  releaseKey = keygen('test-release');
  otherKey = keygen('other-release');
  licence = licenceText(Date.now() + 300 * DAY);
  assert.equal(rt.version, '1.0.0');
  rt.switchedDigests = [];
  const st = await upgrade(rt, rt.api(), signed('2.0.0'));
  assert.equal(st.status, 'completed', JSON.stringify(st.steps));
  assert.deepEqual(
    st.steps.map((s) => s.step),
    ['verify', 'licence', 'preflight', 'pull', 'backup', 'rehearsal', 'switch'],
  );
  assert.match(st.steps[0].detail, /signed release 2000000 \(key test-release, SHA256:/);
  assert.match(st.steps[1].detail, /authorised by the licence lic_upgrade1234/);
  assert.match(st.steps.find((s) => s.step === 'pull')!.detail, /digest verified/);
  assert.deepEqual(rt.switchedDigests, [digestFor('2.0.0')], 'switched to the signed digest');
  assert.equal(st.release!.digest, digestFor('2.0.0'));
  assert.equal((await readReleaseState(path.join(work, '.release-state.json')))!.highest_sequence, 2_000_000);
});

test('signed releases: tampered manifests, unpinned keys and other digests change nothing', async () => {
  const pulled = rt.pulled.length;
  const tampered = async (v: string) => {
    const f = (await fetchRelease(sign(v)))!;
    return { ...f, manifest: Buffer.from(f.manifest.toString().replace(digestFor(v), digestFor('evil'))) };
  };
  let st = await upgrade(rt, rt.api(), signed('3.0.0', { manifest: tampered }));
  assert.equal(st.status, 'aborted');
  assert.equal(st.steps.at(-1)!.step, 'verify');
  assert.match(st.steps.at(-1)!.detail, /signature is not valid/);

  st = await upgrade(rt, rt.api(), signed('3.0.0', { manifest: (v) => fetchRelease(sign(v, otherKey)) }));
  assert.equal(st.status, 'aborted');
  assert.match(st.steps.at(-1)!.detail, /not signed by a release key this bauta trusts/);

  st = await upgrade(rt, rt.api(), signed('3.0.0', { manifest: async () => null }));
  assert.equal(st.status, 'aborted');
  assert.match(st.steps.at(-1)!.detail, /is not a signed release/);
  assert.equal(rt.pulled.length, pulled, 'nothing was even fetched');

  // The registry serves another image than the one signed.
  rt.digestOf = () => digestFor('something-else');
  try {
    st = await upgrade(rt, rt.api(), signed('4.0.0'));
  } finally {
    rt.digestOf = (_v, asked) => asked;
  }
  assert.equal(st.status, 'aborted');
  assert.equal(st.steps.at(-1)!.step, 'pull');
  assert.match(st.steps.at(-1)!.detail, /not the signed sha256:/);
  assert.equal(rt.version, '2.0.0', 'still the old version');
});

test('signed releases: a downgrade is refused unless --allow-downgrade', async () => {
  let st = await upgrade(rt, rt.api(), signed('1.0.0'));
  assert.equal(st.status, 'aborted');
  assert.match(st.steps.at(-1)!.detail, /older than 2\.0\.0 .* --allow-downgrade/);
  assert.equal(rt.version, '2.0.0');
  st = await upgrade(rt, rt.api(), signed('1.0.0', { allowDowngrade: true }));
  assert.equal(st.status, 'completed', JSON.stringify(st.steps));
  assert.equal(rt.version, '1.0.0');
  assert.equal((await readReleaseState(path.join(work, '.release-state.json')))!.highest_sequence, 2_000_000);
});

test('update authorisation: an expired licence blocks the upgrade; an outage uses the cached licence', async () => {
  const pulled = rt.pulled.length;
  const good = licence;
  licence = licenceText(Date.now() - 40 * DAY); // expired, grace (30 days) over
  let st = await upgrade(rt, rt.api(), signed('2.0.0'));
  assert.equal(st.status, 'aborted');
  assert.equal(st.steps.at(-1)!.step, 'licence');
  assert.match(st.steps.at(-1)!.detail, /grace period has ended\. Your backend keeps running/);
  assert.equal(rt.pulled.length, pulled);
  assert.ok((await rt.api().ready())?.ready, 'the running backend is untouched');

  licence = null;
  st = await upgrade(rt, rt.api(), signed('2.0.0'));
  assert.equal(st.status, 'aborted');
  assert.match(st.steps.at(-1)!.detail, /No licence is activated/);

  // A good read caches the signed licence; then the deployment's licence can't be read.
  licence = good;
  st = await upgrade(rt, rt.api(), signed('9.9.9'));
  assert.equal(st.steps.find((s) => s.step === 'licence')!.ok, true);
  licenceDown = true;
  try {
    st = await upgrade(rt, rt.api(), signed('2.0.0'));
  } finally {
    licenceDown = false;
  }
  assert.equal(st.status, 'completed', JSON.stringify(st.steps));
  assert.match(st.steps[1].detail, /cached licence lic_upgrade1234 .*ECONNREFUSED/);
});

test('--allow-unsigned: refused on production deployments, allowed for development builds', async () => {
  let st = await upgrade(rt, rt.api(), signed('9.9.9', { allowUnsigned: true, manifest: async () => null }));
  assert.equal(st.status, 'aborted');
  assert.equal(st.steps.at(-1)!.step, 'verify');
  assert.match(st.steps.at(-1)!.detail, /--allow-unsigned is for development builds only/);

  const was = licence;
  licence = null; // development deployments need no licence
  try {
    st = await upgrade(
      rt,
      rt.api(),
      signed('9.9.9', { allowUnsigned: true, production: false, manifest: async () => null }),
    );
  } finally {
    licence = was;
  }
  assert.deepEqual(
    st.steps.map((s) => [s.step, s.ok]),
    [
      ['verify', true],
      ['licence', true],
      ['preflight', true],
      ['pull', false],
    ],
  );
  assert.match(st.steps[0].detail, /UNSIGNED development build/);
  assert.equal(st.release, null);
  // Even with --allow-unsigned, a signature that is present must verify.
  st = await upgrade(
    rt,
    rt.api(),
    signed('3.0.0', {
      allowUnsigned: true,
      production: false,
      manifest: async (v) => ({ ...(await fetchRelease(sign(v)))!, signature: 'A'.repeat(86) }),
    }),
  );
  assert.equal(st.status, 'aborted');
  assert.match(st.steps.at(-1)!.detail, /signature is not valid/);
});
