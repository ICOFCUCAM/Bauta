import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliHelp, cliReference } from '../../src/cli/help.js';
import { VERSION } from '../../src/version.js';

// Studio's CLI page (M4.1) shows the same commands `bauta help` prints.
test('the CLI reference has every command of the help text, in its sections', () => {
  const r = cliReference();
  assert.equal(r.version, VERSION);
  assert.match(r.summary, /^bauta \S+: develop and manage BautaBase projects$/);
  const titles = r.sections.map((s) => s.title);
  for (const t of ['Local development', 'Migrations', 'Edge Functions', 'Remote project', 'Operations'])
    assert.ok(titles.includes(t), t);
  assert.equal(
    r.sections.find((s) => s.title === 'Migrations')?.note,
    '(local stack, or the linked project with --remote)',
  );
  const all = r.sections.flatMap((s) => s.commands);
  const up = all.find((c) => c.usage === 'migration up [--dry-run]');
  assert.match(up!.description, /--allow-danger/);
  // Every command line of the help is in the reference (lines indented by two, not continuations).
  const help = cliHelp();
  const usages = help
    .split('\n')
    .filter((l) => /^ {2}\S/.test(l) && !/^Add|^In CI/.test(l))
    .map((l) => l.trim().split(/\s{2,}/)[0]);
  assert.equal(all.length, usages.length);
  for (const u of usages)
    assert.ok(
      all.some((c) => c.usage === u),
      u,
    );
  assert.ok(r.footer.some((f) => f.includes('--remote')));
});
