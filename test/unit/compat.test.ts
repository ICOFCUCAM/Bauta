import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { scan } from '../../src/cli/compat.js';

/** The compatibility scanner (design 10). */
test('scan finds Supabase features in code and SQL, and rates them', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'compat-'));
  try {
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await mkdir(path.join(dir, 'supabase', 'migrations'), { recursive: true });
    await mkdir(path.join(dir, 'supabase', 'functions', 'send-email'), { recursive: true });
    await mkdir(path.join(dir, 'node_modules', 'x'), { recursive: true });
    await writeFile(
      path.join(dir, 'src', 'app.tsx'),
      [
        `const { data } = await supabase.from('todos').select('id, title')`,
        `await supabase.rpc('add', { a: 1 })`,
        `supabase.channel('room').on('broadcast', { event: 'x' }, cb)`,
        `await supabase.storage.from('avatars').upload(path, file)`,
        `await supabase.auth.signInWithOAuth({ provider: 'github' })`,
        `await supabase.from('t').select().explain()`,
      ].join('\n'),
    );
    await writeFile(
      path.join(dir, 'supabase', 'migrations', '001_init.sql'),
      `create policy p on t using (auth.uid() = owner);\nselect cron.schedule('x', '* * * * *', 'select 1');\n`,
    );
    await writeFile(
      path.join(dir, 'supabase', 'functions', 'send-email', 'index.ts'),
      `Deno.serve(() => new Response('ok'))`,
    );
    // Ignored: dependencies.
    await writeFile(path.join(dir, 'node_modules', 'x', 'index.js'), `supabase.auth.signInWithSSO()`);

    const r = await scan(dir);
    const byId = new Map(r.findings.map((f) => [f.rule.id, f]));
    for (const id of ['rest', 'rpc', 'realtime-broadcast', 'storage', 'auth-oauth', 'sql-auth'])
      assert.equal(byId.get(id)?.rule.status, 'supported', id);
    assert.equal(byId.get('explain')?.rule.status, 'unsupported');
    assert.equal(byId.get('sql-pg-cron')?.rule.status, 'partial');
    assert.ok(!byId.has('auth-sso'), 'node_modules is skipped');
    assert.deepEqual(byId.get('rpc')?.files, [{ file: path.join('src', 'app.tsx'), line: 2 }]);
    assert.deepEqual(r.edgeFunctions, ['send-email']);
    assert.equal(r.findings[0].rule.status, 'unsupported', 'missing features first');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
