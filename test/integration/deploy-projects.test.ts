import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { main } from '../../src/cli/index.js';
import { parseEnv } from '../../src/cli/project.js';
import type { Io } from '../../src/cli/out.js';
import { loadConfig } from '../../src/config.js';
import { ComposeRuntime, type Exec } from '../../src/ops/compose-runtime.js';

/** Several projects on one server: `bauta deploy add-project` and `bauta deploy projects`. */
let work: string;

const capture = (): Io & { text: () => string } => {
  const lines: string[] = [];
  return {
    out: (l) => lines.push(l),
    err: (l) => lines.push(l),
    text: () => lines.join('\n').replace(/\x1b\[\d+m/g, ''),
  };
};

/** `docker compose config` checks a file without a Docker daemon; skipped where Compose is missing. */
const composeOk = (cwd: string) => {
  const r = spawnSync('docker', ['compose', 'config', '--quiet'], { cwd });
  if (r.error) return;
  assert.equal(r.status, 0, `${cwd}: ${r.stderr?.toString()}`);
};
const composeJson = (cwd: string) => {
  const r = spawnSync('docker', ['compose', 'config', '--format', 'json'], { cwd });
  return r.error || r.status !== 0 ? null : JSON.parse(r.stdout.toString());
};

before(async () => {
  work = await mkdtemp(path.join(tmpdir(), 'bauta-projects-'));
});
after(async () => {
  await rm(work, { recursive: true, force: true });
});

test('two projects on a new server: one Caddy, separate databases, secrets and limits', async () => {
  const dir = path.join(work, 'deploy');
  const run = async (...args: string[]) => {
    const io = capture();
    const code = await main(args, io);
    return { code, text: io.text() };
  };
  const a = await run(
    'deploy',
    'add-project',
    'flyttgo',
    '--domain',
    'api.flyttgo.example',
    '--dir',
    dir,
    '--email',
    'ops@example.com',
  );
  assert.equal(a.code, 0, a.text);
  const b = await run(
    'deploy',
    'add-project',
    'pages',
    '--domain',
    'api.pages.example',
    '--site-url',
    'https://pages.example',
    '--memory',
    '512m',
    '--db-memory',
    '768m',
    '--pitr',
    '--dir',
    dir,
  );
  assert.equal(b.code, 0, b.text);
  assert.match(b.text, /caddy reload/);

  // The root runs only Caddy, which sees the sites but never a project's secrets.
  const root = await readFile(path.join(dir, 'docker-compose.yml'), 'utf8');
  assert.doesNotMatch(root, /postgres|bauta\.env/);
  assert.match(root, /\.\/sites:\/etc\/caddy\/sites:ro/);
  assert.doesNotMatch(root, /\.\/projects/);
  assert.match(
    await readFile(path.join(dir, 'Caddyfile'), 'utf8'),
    /email ops@example\.com[\s\S]*import \/etc\/caddy\/sites\/\*\.Caddyfile/,
  );
  assert.match(
    await readFile(path.join(dir, 'sites/flyttgo.Caddyfile'), 'utf8'),
    /api\.flyttgo\.example \{[\s\S]*reverse_proxy bauta-flyttgo:8000/,
  );
  assert.match(await readFile(path.join(dir, 'sites/pages.Caddyfile'), 'utf8'), /reverse_proxy bauta-pages:8000/);

  const env = async (p: string, f: string) => parseEnv(await readFile(path.join(dir, 'projects', p, f), 'utf8'));
  const [fe, fa, pe, pa] = await Promise.all([
    env('flyttgo', '.env'),
    env('flyttgo', 'bauta.env'),
    env('pages', '.env'),
    env('pages', 'bauta.env'),
  ]);
  for (const k of ['POSTGRES_PASSWORD', 'BAUTA_DB_PASSWORD'] as const) assert.notEqual(fe[k], pe[k], k);
  for (const k of ['BAUTA_JWT_SECRET', 'BACKUP_ENCRYPTION_KEY'] as const) assert.notEqual(fa[k], pa[k], k);
  for (const p of ['flyttgo', 'pages'])
    for (const f of ['.env', 'bauta.env'])
      assert.equal((await stat(path.join(dir, 'projects', p, f))).mode & 0o777, 0o600, `${p}/${f}`);
  assert.equal(pe.BAUTA_MEMORY, '512m');
  assert.equal(pe.DB_MEMORY, '768m');
  assert.equal(fe.BAUTA_MEMORY, '1g');
  assert.equal(fe.BAUTA_DOMAIN, 'api.flyttgo.example');
  // Each project's settings are valid production settings of its own.
  const cfg = loadConfig(pa);
  assert.equal(cfg.env, 'production');
  assert.equal(cfg.auth.externalUrl, 'https://api.pages.example');
  assert.equal(cfg.auth.siteUrl, 'https://pages.example');
  assert.equal(cfg.backups.pitr.enabled, true);
  assert.equal(loadConfig(fa).backups.pitr.enabled, false);

  for (const d of [dir, path.join(dir, 'projects/flyttgo'), path.join(dir, 'projects/pages')]) composeOk(d);
  const pj = composeJson(path.join(dir, 'projects/pages'));
  if (pj) {
    assert.equal(pj.name, 'bauta-pages', 'volumes are per project');
    assert.deepEqual(Object.keys(pj.services.db.networks), ['default'], 'the database stays off the shared network');
    assert.deepEqual(pj.services.bauta.networks.edge.aliases, ['bauta-pages']);
    assert.equal(pj.networks.edge.name, 'bauta-edge');
    assert.equal(pj.networks.edge.external, true);
    assert.equal(pj.services.bauta.mem_limit, String(512 * 1024 ** 2));
    assert.equal(pj.services.db.ports, undefined);
  }

  // bauta upgrade works on a project folder as it does on a deploy init one.
  const calls: string[] = [];
  const exec: Exec = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    return { code: 0, stdout: '', stderr: '' };
  };
  const rt = new ComposeRuntime(path.join(dir, 'projects/pages'), exec);
  assert.equal(await rt.currentVersion(), pe.BAUTA_VERSION);

  const list = await run('deploy', 'projects', '--dir', dir);
  assert.equal(list.code, 0, list.text);
  assert.match(list.text, /flyttgo\s+api\.flyttgo\.example/);
  assert.match(list.text, /pages\s+api\.pages\.example\s+\S+\s+512m \/ 768m/);

  // Refused: a name taken, a domain taken, a reserved or bad name, a bad size.
  assert.equal((await run('deploy', 'add-project', 'pages', '--domain', 'x.example.com', '--dir', dir)).code, 1);
  const dup = await run('deploy', 'add-project', 'other', '--domain', 'api.pages.example', '--dir', dir);
  assert.equal(dup.code, 1);
  assert.match(dup.text, /already project pages/);
  assert.equal((await run('deploy', 'add-project', 'main', '--domain', 'm.example.com', '--dir', dir)).code, 1);
  assert.equal((await run('deploy', 'add-project', 'Bad_Name', '--domain', 'b.example.com', '--dir', dir)).code, 1);
  assert.equal(
    (await run('deploy', 'add-project', 'ok', '--domain', 'o.example.com', '--memory', 'lots', '--dir', dir)).code,
    1,
  );
});

test('a deploy init server takes more projects; hand-edited files are left alone', async () => {
  const dir = path.join(work, 'single');
  assert.equal(await main(['deploy', 'init', dir, '--domain', 'api.first.example', '--yes'], capture()), 0);
  const io = capture();
  assert.equal(
    await main(['deploy', 'add-project', 'second', '--domain', 'api.second.example', '--dir', dir], io),
    0,
    io.text(),
  );
  assert.match(io.text(), /Caddy joins the projects network/);
  const compose = await readFile(path.join(dir, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /aliases: \[bauta-main\]/);
  assert.match(compose, /\.\/sites:\/etc\/caddy\/sites:ro/);
  assert.match(compose, /name: bauta-edge/);
  const caddy = await readFile(path.join(dir, 'Caddyfile'), 'utf8');
  assert.match(caddy, /reverse_proxy bauta-main:8000/);
  assert.match(caddy, /import \/etc\/caddy\/sites\/\*\.Caddyfile/);
  composeOk(dir);
  composeOk(path.join(dir, 'projects/second'));
  const j = composeJson(dir);
  if (j) {
    assert.deepEqual(Object.keys(j.services.caddy.networks).sort(), ['default', 'edge']);
    assert.deepEqual(
      Object.keys(j.services.db.networks),
      ['default'],
      'the first project’s database stays private too',
    );
  }
  // A third project changes nothing more in the root.
  assert.equal(
    await main(['deploy', 'add-project', 'third', '--domain', 'api.third.example', '--dir', dir], capture()),
    0,
  );
  assert.equal(await readFile(path.join(dir, 'docker-compose.yml'), 'utf8'), compose);
  const list = capture();
  assert.equal(await main(['deploy', 'projects', '--dir', dir], list), 0);
  assert.match(list.text(), /main\s+api\.first\.example[\s\S]*second[\s\S]*third/);

  const edited = path.join(work, 'edited');
  assert.equal(await main(['deploy', 'init', edited, '--domain', 'api.edited.example', '--yes'], capture()), 0);
  const c = await readFile(path.join(edited, 'Caddyfile'), 'utf8');
  await writeFile(path.join(edited, 'Caddyfile'), c.replace('reverse_proxy bauta:8000', 'reverse_proxy bauta:9000'));
  const refused = capture();
  assert.equal(await main(['deploy', 'add-project', 'x1', '--domain', 'api.x1.example', '--dir', edited], refused), 1);
  assert.match(refused.text(), /changed by hand/);
});
