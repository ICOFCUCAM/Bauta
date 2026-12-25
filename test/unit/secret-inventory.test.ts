import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { SEALED_STORES } from '../../src/ops/secret-rotation.js';

async function sources(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await sources(p)));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

test('every SecretBox purpose in the source is in the rotation inventory', async () => {
  const known = new Set(SEALED_STORES.map((s) => s.purpose));
  const found = new Map<string, string>();
  for (const file of await sources('src')) {
    const text = await readFile(file, 'utf8');
    for (const m of text.matchAll(/new SecretBox\(([^)]*)\)/g)) {
      const args = m[1].split(',').map((a) => a.trim());
      if (file.endsWith(path.join('ops', 'secret-rotation.ts'))) continue;
      // The control plane seals with its own key (CONTROL_MFA_KEY) in its own database, not with a
      // project's JWT secret, so rotate-jwt-secret has nothing to re-seal there.
      if (file.includes(`${path.sep}control${path.sep}`)) continue;
      const purpose = args[1] ? args[1].replace(/^'|'$/g, '') : 'mfa-secret-encryption';
      assert.match(purpose, /^[a-z0-9-]+$/, `${file}: SecretBox purpose must be a string literal (${m[0]})`);
      found.set(purpose, file);
    }
  }
  for (const [purpose, file] of found)
    assert.ok(
      known.has(purpose),
      `${file} seals with '${purpose}', which rotate-jwt-secret does not re-seal: add it to SEALED_STORES`,
    );
  assert.ok(known.has('auth-signing-keys'));
});
