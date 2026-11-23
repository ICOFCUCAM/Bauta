import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { main } from '../../src/cli/index.js';
import { start } from '../../src/cli/local.js';
import type { Io } from '../../src/cli/out.js';

/**
 * `stopalava start` with its own PostgreSQL in Docker, as a developer would run it.
 * Needs Docker, so it runs where TEST_CLI_DOCKER=1 (in CI).
 */
const capture = (): Io & { text: () => string } => {
  const lines: string[] = [];
  return {
    out: (l) => lines.push(l),
    err: (l) => lines.push(l),
    text: () => lines.join('\n').replace(/\x1b\[\d+m/g, ''),
  };
};

test(
  'start runs PostgreSQL in Docker; stop --delete-data removes it',
  { skip: !process.env.TEST_CLI_DOCKER },
  async () => {
    const cwd = process.cwd();
    const saved = { ...process.env };
    const dir = await mkdtemp(path.join(tmpdir(), 'stopalava-cli-docker-'));
    process.chdir(dir);
    let stop: (() => Promise<void>) | undefined;
    try {
      const io = capture();
      assert.equal(await main(['init', '.', '--name', 'docker-check'], io), 0, io.text());
      const cfg = JSON.parse(await readFile('stopalava/config.json', 'utf8'));
      cfg.api.port = 55_431;
      cfg.db.port = 55_432;
      await writeFile('stopalava/config.json', JSON.stringify(cfg));
      await appendFile('stopalava/.env', 'SENTINEL_STORE=memory\n');

      const out = capture();
      stop = await start(out, { stopAfterStart: true, noWatch: true });
      assert.match(out.text(), /Starting PostgreSQL \(postgres:17-alpine\) in Docker/);
      assert.match(out.text(), /deployed hello/);
      const st = capture();
      await main(['status'], st);
      assert.match(st.text(), /Database\s+running/);
      const hi = capture();
      assert.equal(await main(['functions', 'invoke', 'hello', '--data', '{"name":"Docker"}'], hi), 0, hi.text());
      assert.match(hi.text(), /Hello, Docker!/);
    } finally {
      await stop?.();
      const down = capture();
      await main(['stop', '--delete-data'], down);
      assert.match(down.text(), /Deleted the local database/);
      process.chdir(cwd);
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      await rm(dir, { recursive: true, force: true });
    }
  },
);
