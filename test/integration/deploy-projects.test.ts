import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { main } from '../../src/cli/index.js';
import { removeProject } from '../../src/cli/deploy-projects.js';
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
    return { code: 0, output: '' };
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

/** A stubbed Docker: records each call and acts out `compose cp` (the files appear on the host). */
const fakeDocker = (opts: { running?: string; fail?: RegExp } = {}) => {
  const calls: { args: string; cwd: string }[] = [];
  const exec: Exec = async (cmd, args, cwd) => {
    const line = [cmd, ...args].join(' ');
    calls.push({ args: line, cwd });
    if (opts.fail?.test(line)) return { code: 1, output: 'simulated failure' };
    if (args[1] === 'ps') return { code: 0, output: opts.running ?? 'db\nbauta\n' };
    if (args[1] === 'cp') {
      const to = args[3];
      if (args[2].startsWith('db:')) await writeFile(to, 'PGDMP fake dump');
      else await mkdir(to, { recursive: true });
    }
    return { code: 0, output: '' };
  };
  return { calls, exec };
};

test('the project list: names and addresses only, mounted read-only, unlisted projects left out', async () => {
  const dir = path.join(work, 'registry');
  const run = async (...args: string[]) => {
    const io = capture();
    return { code: await main(args, io), text: io.text() };
  };
  assert.equal((await run('deploy', 'add-project', 'alpha', '--domain', 'api.alpha.example', '--dir', dir)).code, 0);
  const b = await run('deploy', 'add-project', 'beta', '--domain', 'api.beta.example', '--dir', dir);
  assert.equal(b.code, 0, b.text);
  assert.match(b.text, /registry\/projects\.json/);
  const hidden = await run(
    'deploy',
    'add-project',
    'hidden',
    '--domain',
    'api.hidden.example',
    '--unlisted',
    '--dir',
    dir,
  );
  assert.equal(hidden.code, 0, hidden.text);

  const file = path.join(dir, 'registry/projects.json');
  const text = await readFile(file, 'utf8');
  const reg = JSON.parse(text);
  assert.equal(reg.format, 'bauta-projects/1');
  assert.deepEqual(
    reg.projects.map((p: { name: string }) => p.name),
    ['alpha', 'beta'],
    'an unlisted project is not in the list',
  );
  assert.deepEqual(Object.keys(reg.projects[0]).sort(), ['domain', 'name', 'studio_url', 'url', 'version']);
  assert.equal(reg.projects[1].studio_url, 'https://api.beta.example/studio/');
  // No secret of any project is in the list.
  for (const p of ['alpha', 'beta', 'hidden']) {
    const e = parseEnv(await readFile(path.join(dir, 'projects', p, 'bauta.env'), 'utf8'));
    for (const k of ['BAUTA_JWT_SECRET', 'BACKUP_ENCRYPTION_KEY', 'DATABASE_URL']) assert.ok(!text.includes(e[k]), k);
  }
  assert.equal((await stat(file)).mode & 0o777, 0o644);

  // Listed projects read the folder read-only; the unlisted one gets no list at all.
  const alpha = await readFile(path.join(dir, 'projects/alpha/docker-compose.yml'), 'utf8');
  assert.match(alpha, /- \.\.\/\.\.\/registry:\/data\/deployment:ro/);
  assert.doesNotMatch(await readFile(path.join(dir, 'projects/hidden/docker-compose.yml'), 'utf8'), /registry/);
  assert.match(await readFile(path.join(dir, 'projects/hidden/.env'), 'utf8'), /BAUTA_PROJECT_LISTED=no/);
  composeOk(path.join(dir, 'projects/alpha'));

  // A project folder written before the list existed gets the mount on the next change.
  await writeFile(
    path.join(dir, 'projects/alpha/docker-compose.yml'),
    alpha.replace(/ {6}# The deployment's project list.*\n {6}- \.\.\/\.\.\/registry:\/data\/deployment:ro\n/, ''),
  );
  const listed = await run('deploy', 'projects', '--dir', dir);
  assert.match(listed.text, /hidden\s+api\.hidden\.example\s+\S+\s+1g \/ 1g\s+no/);
  const c = await run('deploy', 'add-project', 'gamma', '--domain', 'api.gamma.example', '--dir', dir);
  assert.match(c.text, /projects\/alpha\/docker-compose\.yml \(mounts the project list/);
  assert.equal(await readFile(path.join(dir, 'projects/alpha/docker-compose.yml'), 'utf8'), alpha);

  // A converted deploy init server: its first project ("main") reads the list too.
  const single = path.join(work, 'registry-single');
  assert.equal(await main(['deploy', 'init', single, '--domain', 'api.one.example', '--yes'], capture()), 0);
  assert.equal(
    await main(['deploy', 'add-project', 'two', '--domain', 'api.two.example', '--dir', single], capture()),
    0,
  );
  assert.match(await readFile(path.join(single, 'docker-compose.yml'), 'utf8'), /- \.\/registry:\/data\/deployment:ro/);
  const sreg = JSON.parse(await readFile(path.join(single, 'registry/projects.json'), 'utf8'));
  assert.deepEqual(
    sreg.projects.map((p: { name: string; domain: string }) => `${p.name} ${p.domain}`),
    ['main api.one.example', 'two api.two.example'],
  );
  composeOk(single);
});

test('remove-project: refused by default; with --yes and the name, final backup, then everything goes', async () => {
  const dir = path.join(work, 'remove');
  for (const [n, d] of [
    ['keep', 'api.keep.example'],
    ['gone', 'api.gone.example'],
  ])
    assert.equal(await main(['deploy', 'add-project', n, '--domain', d, '--dir', dir], capture()), 0);
  const gone = path.join(dir, 'projects/gone');
  const secrets = parseEnv(await readFile(path.join(gone, 'bauta.env'), 'utf8'));

  // Refusals change nothing and never call Docker.
  const refuse = async (o: Partial<Parameters<typeof removeProject>[1]>, re: RegExp) => {
    const d = fakeDocker();
    const io = capture();
    await assert.rejects(removeProject(io, { dir, name: 'gone', exec: d.exec, ask: async () => '', ...o }), re);
    assert.equal(d.calls.length, 0);
    assert.ok(existsSync(path.join(gone, 'docker-compose.yml')));
    return io.text();
  };
  const plan = await refuse({}, /Nothing was removed/);
  assert.match(plan, /final backup[\s\S]*docker compose down --volumes/);
  await refuse({ yes: true }, /name typed \(none\) is not gone/);
  await refuse({ yes: true, confirm: 'keep' }, /is not gone/);
  await refuse({ yes: true, confirm: 'nope', name: 'nope' }, /There is no project nope/);
  await refuse({ yes: true, confirm: '../x', name: '../x' }, /There is no project/);
  // Through the CLI too: no --yes, no name.
  const cli = capture();
  assert.equal(await main(['deploy', 'remove-project', 'gone', '--dir', dir], cli), 1);
  assert.match(cli.text(), /Nothing was removed[\s\S]*--yes --confirm-name gone/);
  assert.equal(await main(['deploy', 'remove-project', 'gone', '--dir', dir, '--yes'], capture()), 1);
  assert.ok(existsSync(gone));

  // The final backup needs the project running; a failed backup step removes nothing.
  const stopped = fakeDocker({ running: 'db\n' });
  await assert.rejects(
    removeProject(capture(), { dir, name: 'gone', yes: true, confirm: 'gone', exec: stopped.exec }),
    /needs gone's db and bauta running[\s\S]*/,
  );
  const broken = fakeDocker({ fail: /pg_dump / });
  await assert.rejects(
    removeProject(capture(), { dir, name: 'gone', yes: true, confirm: 'gone', exec: broken.exec }),
    /pg_dump failed/,
  );
  assert.ok(!broken.calls.some((c) => c.args.includes('down')), 'nothing is stopped when the backup fails');
  assert.ok(existsSync(path.join(gone, 'bauta.env')));

  // Success: the name typed when asked.
  const d = fakeDocker();
  const io = capture();
  const r = await removeProject(io, { dir, name: 'gone', yes: true, exec: d.exec, ask: async () => 'gone' });
  const order = d.calls.map((c) => c.args);
  const idx = (re: RegExp) => order.findIndex((a) => re.test(a));
  assert.ok(idx(/pg_dump -U postgres -d bauta -Fc/) >= 0);
  assert.ok(idx(/pg_dumpall -U postgres --globals-only/) >= 0);
  assert.ok(idx(/compose cp bauta:\/data\/storage/) >= 0);
  assert.ok(idx(/compose cp bauta:\/data\/backups/) >= 0);
  assert.ok(idx(/compose down --volumes --remove-orphans/) > idx(/compose cp bauta:\/data\/backups/), 'backup first');
  assert.ok(
    d.calls.filter((c) => /down/.test(c.args)).every((c) => c.cwd === gone),
    'only the removed project stops',
  );
  const reload = d.calls.find((c) => /caddy reload/.test(c.args));
  assert.equal(reload?.cwd, dir);
  // The backup holds the dump, the files and the secrets, private to the operator.
  assert.ok(r.backup);
  assert.equal((await readFile(path.join(r.backup, 'database.dump'), 'utf8')).slice(0, 5), 'PGDMP');
  assert.equal(
    parseEnv(await readFile(path.join(r.backup, 'bauta.env'), 'utf8')).BAUTA_JWT_SECRET,
    secrets.BAUTA_JWT_SECRET,
  );
  assert.equal((await stat(path.join(r.backup, 'bauta.env'))).mode & 0o777, 0o600);
  assert.equal((await stat(path.join(dir, 'removed'))).mode & 0o777, 0o700);
  assert.match(await readFile(path.join(r.backup, 'README.md'), 'utf8'), /pg_restore/);
  // The project, its site and its entry are gone; the other project is untouched.
  assert.ok(!existsSync(gone));
  assert.ok(!existsSync(path.join(dir, 'sites/gone.Caddyfile')));
  assert.ok(existsSync(path.join(dir, 'sites/keep.Caddyfile')));
  const reg = JSON.parse(await readFile(path.join(dir, 'registry/projects.json'), 'utf8'));
  assert.deepEqual(
    reg.projects.map((p: { name: string }) => p.name),
    ['keep'],
  );
  assert.match(io.text(), /Removed project gone[\s\S]*DNS record for api\.gone\.example/);

  // The last project needs --last; --no-backup skips the backup (and needs nothing running).
  const last = fakeDocker({ running: '' });
  await assert.rejects(
    removeProject(capture(), { dir, name: 'keep', yes: true, confirm: 'keep', exec: last.exec }),
    /last project on this server[\s\S]*/,
  );
  assert.equal(last.calls.length, 0);
  const r2 = await removeProject(capture(), {
    dir,
    name: 'keep',
    yes: true,
    confirm: 'keep',
    last: true,
    backup: false,
    exec: last.exec,
  });
  assert.equal(r2.backup, undefined);
  assert.ok(!last.calls.some((c) => /pg_dump|compose cp|compose ps/.test(c.args)));
  assert.ok(!existsSync(path.join(dir, 'projects/keep')));
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'registry/projects.json'), 'utf8')).projects, []);

  // The deployment's first project (deploy init) is never removed here.
  const single = path.join(work, 'remove-single');
  assert.equal(await main(['deploy', 'init', single, '--domain', 'api.first.example', '--yes'], capture()), 0);
  assert.equal(
    await main(['deploy', 'add-project', 'more', '--domain', 'api.more.example', '--dir', single], capture()),
    0,
  );
  const m = fakeDocker();
  await assert.rejects(
    removeProject(capture(), { dir: single, name: 'main', yes: true, confirm: 'main', last: true, exec: m.exec }),
    /first project/,
  );
  assert.equal(m.calls.length, 0);
});

test('the command Studio builds (Projects → New project) is one the CLI runs as it is', async () => {
  // @ts-expect-error Studio module (plain JS, no declarations)
  const { addProjectCommand, removeProjectCommand } = await import('../../studio/app/pages/projects.js');
  const dir = path.join(work, 'from-studio');
  const bad = addProjectCommand(
    {
      name: 'Main',
      domain: 'nope',
      siteUrl: 'http://x',
      memory: 'lots',
      dbMemory: '',
      pitr: false,
      unlisted: false,
      dir,
    },
    [],
  );
  assert.equal(bad.problems.length, 4, bad.problems.join(' '));
  const taken = addProjectCommand(
    {
      name: 'shop',
      domain: 'api.shop.example',
      siteUrl: '',
      memory: '',
      dbMemory: '',
      pitr: false,
      unlisted: false,
      dir,
    },
    ['shop'],
  );
  assert.match(taken.problems.join(' '), /already a project/);
  const r = addProjectCommand(
    {
      name: 'shop',
      domain: 'https://API.shop.example/',
      siteUrl: 'https://shop.example',
      memory: '512m',
      dbMemory: '2g',
      pitr: true,
      unlisted: true,
      dir,
    },
    [],
  );
  assert.deepEqual(r.problems, []);
  assert.equal(
    r.command,
    `bauta deploy add-project shop --domain api.shop.example --site-url https://shop.example --memory 512m --db-memory 2g --pitr --unlisted --dir ${dir}`,
  );
  const argv = r.command.split(' ').slice(1);
  const io = capture();
  assert.equal(await main(argv, io), 0, io.text());
  const env = parseEnv(await readFile(path.join(dir, 'projects/shop/.env'), 'utf8'));
  assert.equal(env.BAUTA_MEMORY, '512m');
  assert.equal(env.BAUTA_PROJECT_LISTED, 'no');
  // And the delete command it shows is the one remove-project expects (here: refused as the last one).
  const del = removeProjectCommand('shop', dir).split(' ').slice(1);
  const out = capture();
  assert.equal(await main(del, out), 1);
  assert.match(out.text(), /last project on this server/);
});
